// AIR-489 / ADR 0166 (option A). The bounded same-run Film bridge of a rated-only Diary id.
// A Diary row carries a Letterboxd id (poster) and the film slug of the same row. When the id has no TMDB link yet, one ordinary Ratings step may
// check the SOURCE for at most STEP_LIMIT ids, after the watched/rating facts are durable: an existing trusted D1 bridge is consumed first
// (catalogFilmIdentityBridge, read only); otherwise `boxd.it/<lid>` must land on `/film/<slug>/` of the same Diary row, the page must carry one movie
// `data-tmdb-id`, the page's canonical path and shortlink must agree and the TMDB movie document must agree with the page title and year. A title,
// a year or a slug alone is never proof (ADR 0087, ADR 0104 stays export-only). Only a unanimous result admits a Film through the existing fenced
// `applyRatedAdmissionRetention` (receipt pattern of ADR 0105) and links the movie id with the existing `LetterboxdFacts.linkFilm` alias protocol.
// Anything else stays `pending` in one bounded document with a reason and a retry time; only ordinary Ratings runs retry it. It never throws into the
// run: the rating fact and the Event do not wait for it. Concatenated into the Worker like the other server modules: one global, no exports.
const LetterboxdDiaryIdentity=(()=>{
 const LINK_REASONS=new Set(['linking','link_failed','lid_only_intent']);
 // ADR 0184: an id whose Ratings link is durable but whose canonical claim is not proved yet keeps this bounded local state, so an id that has left Diary page 1 is still offered again by a later ordinary step (no source request, no Task).
 const CLAIM_REASON='claim_pending';
 const STEP_LIMIT=3,MAX_ATTEMPTS=6,STEP_BUDGET_MS=40000,WRITE_RESERVE_MS=15000;
 const HOUR=3600000,MINUTE=60000;
 // AIR-599 (review of PR #1009): the exclusive ownership of ONE source check. Before it reaches the source a step reserves the id on the shared entry (a `reservation` with its check id and an expiry). Another step skips a reserved id
 // (`in_flight`), so one reservation means at most one real check; a crash leaves a reservation that simply expires; every write of the holder is bound to the reserved entry, so an owner action in between voids it.
 const RESERVATION_MS=5*MINUTE;
 const LID=/^[A-Za-z0-9_-]{1,80}$/,SLUG=/^[a-z0-9-]{1,200}$/,TMDB=/^[1-9]\d{0,11}$/;
 const iso=ms=>new Date(ms).toISOString();
 // AIR-599 / ADR 0207 decision 4b: ONE classifier for both callers of the check (the Ratings Diary phase and the Watchlist admission step).
 //  transport  no attempt; the place in the queue is kept; `streak + 1`; due again after 15 min · 2^min(streak − 1, 5) (at most 8 h)
 //  not_now    no attempt; the place is kept; due again at the next run
 //  gone       a 404 or 410 of boxd.it, the film page or the TMDB movie: +1 attempt, review backoff
 //  definite   any other answer that disagrees or cannot be used: +1 attempt, review backoff; owner review at the cap
 //  settled    verified and admitted / present, or dismissed by the owner
 const TRANSPORT_REASONS=new Set(['forbidden','challenge','rate_limited','timeout','network_error','upstream_5xx','tmdb_unavailable','upstream_cooldown']);
 const NOT_NOW_REASONS=new Set(['deferred','unavailable','admission_closed','admission_unavailable','in_flight','admission_skipped','admission_held','diary_cap','epoch_fenced','persist_failed','owner_requeued','entry_changed','checking','ownership_changed']);
 const GONE_REASONS=new Set(['not_found']);
 const SETTLED_REASONS=new Set(['verified','linked','lid_only','owner_dismissed']);
 function classify(reason){
  const r=String(reason||'');
  if(TRANSPORT_REASONS.has(r))return 'transport';
  if(NOT_NOW_REASONS.has(r))return 'not_now';
  if(GONE_REASONS.has(r))return 'gone';
  if(SETTLED_REASONS.has(r))return 'settled';
  if(DEFINITE_REASONS.has(r))return 'definite';
  // ADR 0252 (review round 6): a reason this classifier does not know is NOT a charged source answer. It is an uncharged `not_now` that waits the fixed last-tier delay (see `unclassifiedDelay`), never terminal and never
  // immediately due again. The persisted class enum is unchanged (migration 0073); the disposition `unclassified` is derived from the stored class and reason (`dispositionOf`), not persisted.
  return 'not_now';
 }
 // The positive inventory of the reasons that are a charged source answer (`definite`): the page or TMDB answered, and the answer disagrees or cannot be used. One list for every caller (the Ratings Diary phase, the Personal
 // settlement and the Watchlist admission handoff); a reason absent from every list is `unclassified`.
 const DEFINITE_REASONS=new Set([
  'source_unavailable','redirect_loop','redirect','ownership_incomplete','finalize_refused','tmdb_missing','tmdb_invalid','title_missing','slug_missing','page_missing','invalid_lid','lid_unverified','film_missing',
  'evidence_unrecorded','settled_unexpected','attach_not_recorded','attach_root_invalid','admission_missing','lid_only_present','lid_only_page','lid_only_ownership_incomplete','ratings_tmdb_link','check_failed','intent_moved',
  'unresolved','acquire_failed','cooldown_invalid','page_tools_missing','fetch_failed','tmdb_fetch_failed','oversized','link_interrupted',
  'admission_conflict','admission_failed','admission_not_confirmed','canonical_mismatch','link_conflict','not_proved','other_code','page_year_inconsistent','page_year_missing','pending_pair_incomplete','pending_pair_mismatch',
  // the review vocabulary of the shared page/identity evidence (src/letterboxd-identity.js) and the typed outcomes of AIR-670
  'tmdb_contradiction','page_unreadable','duplicate_tmdb','export_year_missing','historical_alias_conflict','intent_conflict','ledger_ambiguous','ledger_candidate_differs','metadata_unparsed','not_fetched','off_site','owner_review','page_incomplete','queue_incomplete','same_title_year','shortlink_missing','title_alias_only','title_differs','tmdb_already_imported','verified_conflict','year_disagrees','year_off_by_one',
  'bridge_conflict','bridge_retired','detail_id_mismatch','detail_missing','detail_title_mismatch','detail_year_mismatch','identity_not_tmdb','lid_claim_conflict','film_id_taken','code_on_other_film','other_code_on_film','other_tmdb_claim','tmdb_tv','parser_defect','tmdb_contradiction','shortlink_mismatch','slug_mismatch','source_changed','tmdb_multiple','tmdb_not_movie','tmdb_not_tv','tmdb_type_missing','unparsable_page','evidence_not_in_force','needs_owner_review',
 ]);
 // The fixed positive delay of an unclassified reason: the last review tier (48 h), the same at every repetition; it charges no attempt.
 const unclassifiedDelay=()=>reviewDelayMs(MAX_ATTEMPTS);
 const knownReason=reason=>{const r=String(reason||'');return TRANSPORT_REASONS.has(r)||NOT_NOW_REASONS.has(r)||GONE_REASONS.has(r)||SETTLED_REASONS.has(r)||DEFINITE_REASONS.has(r)||LINK_REASONS.has(r)||r===CLAIM_REASON;};
 const unclassifiedReason=reason=>!knownReason(reason);
 // The derived diagnostic disposition of a stored entry (never persisted, not an owner terminal): `unclassified` when the entry's own reason is outside every inventory; otherwise its stored/derived class.
 const dispositionOf=entry=>{if(!entry)return null;const stored=['transport','not_now','gone','definite','settled','intent'].includes(entry.class)?entry.class:null;return (stored===null||stored==='not_now')&&unclassifiedReason(entry.reason)?'unclassified':(stored||classify(entry.reason));};
 // The class an owner sees: an entry at the attempt cap is terminal and visible (`needs_owner_review`), never dropped.
 // The PERSISTED typed class (recorded by the writer that charged/backed off the entry) wins over re-deriving a
 // class from the reason string: operational reasons (acquire_failed, cooldown_invalid, page_tools_missing)
 // classify definite by name, and re-deriving would surface them as charged progress they never were.
 const storedClass=entry=>['transport','not_now','gone','definite','settled','intent'].includes(entry?.class)?entry.class:null;
 const visibleClass=entry=>{if(!entry)return null;const c=storedClass(entry)||classify(entry.reason);return (Number(entry.attempts)||0)>=MAX_ATTEMPTS&&c!=='settled'?'needs_owner_review':c;};
 // Review backoff after the n-th charged attempt: 12 h · 2^(n − 1), capped at 48 h. Transport backoff after the n-th consecutive transport stop: 15 min · 2^min(n − 1, 5).
 const reviewDelayMs=attempts=>Math.min(48*HOUR,12*HOUR*2**Math.min(Math.max(attempts-1,0),4));
 const transportDelayMs=streak=>15*MINUTE*2**Math.min(Math.max(streak-1,0),5);
 // Kept for callers that still pass a reason (the claim backoff): a transport reason waits like a transport stop, anything else like a review.
 const delayMs=(reason,attempts)=>classify(reason)==='transport'?transportDelayMs(attempts):reviewDelayMs(attempts);
 // Errors of the admission write that mean "not now" (the writer, its fence or its marker), not "the source said no".
 const ADMISSION_NOT_NOW={letterboxd_admission_closed:'admission_closed',letterboxd_admission_unavailable:'admission_unavailable',film_person_unavailable:'admission_unavailable',film_person_fence:'admission_unavailable',film_person_held:'admission_held',admission_unavailable:'admission_unavailable',canonical_read_unavailable:'admission_unavailable',letterboxd_epoch_fence:'epoch_fenced',operation_key_in_flight:'in_flight',budget:'deferred',intent_unwritten:'deferred'};
 // The source answers of one fetch, split (AIR-599): a 404/410 is `not_found` (gone), a 5xx is `upstream_5xx` (transport), a network failure is `network_error`.
 function pageReason(result){
  if(result.stop)return result.stop==='fetch_failed'&&result.network?'network_error':result.stop;
  if((result.review==='fetch_failed'||result.review==='tmdb_fetch_failed')&&Number.isInteger(result.status)){
   if(result.status===404||result.status===410)return 'not_found';
   if(result.status>=500)return 'upstream_5xx';
  }
  return result.review;
 }

 // Pure. The decision for one Diary id from what the source showed. page: {html,landing} from the redirect follow, detail: the TMDB movie document.
 function verifyPage({lid,slug,page},tools){
  if(!LID.test(String(lid||'')))return {state:'unresolved',reason:'invalid_lid'};
  if(typeof slug!=='string'||!SLUG.test(slug))return {state:'unresolved',reason:'slug_missing'};
  if(!page||typeof page.html!=='string'||!page.landing)return {state:'unresolved',reason:'page_missing'};
  const evidence=LetterboxdIdentity.pageEvidence(page.html,page.landing,tools);
  if(!evidence||evidence.kind!=='page')return {state:'unresolved',reason:evidence?.kind||'unparsable_page'};
  if(evidence.path!=='/film/'+slug+'/')return {state:'unresolved',reason:'slug_mismatch'};
  if(evidence.shortlinkPresent&&evidence.shortCode!==lid)return {state:'unresolved',reason:'shortlink_mismatch'};
  if(evidence.canonicalPath&&evidence.canonicalPath!==evidence.path)return {state:'unresolved',reason:'canonical_mismatch'};
  if(!evidence.tmdbIds.length)return {state:'unresolved',reason:'tmdb_missing'};
  if(evidence.tmdbIds.length>1)return {state:'unresolved',reason:'tmdb_multiple'};
  if(!(evidence.tmdbTypes.length===1&&evidence.tmdbTypes[0]==='movie'))return {state:'unresolved',reason:evidence.tmdbTypes.length?'tmdb_not_movie':'tmdb_type_missing'};
  if(!evidence.title)return {state:'unresolved',reason:'title_missing'};
  // ADR 0277: a movie page may show no year (the year stays unknown); two different years are refused.
  if(evidence.years.length>1)return {state:'unresolved',reason:'page_year_inconsistent'};
  const tmdb=evidence.tmdbIds[0];
  if(!TMDB.test(tmdb))return {state:'unresolved',reason:'tmdb_invalid'};
  return {state:'page_ok',tmdb,title:evidence.title,year:evidence.years[0]??null,filmPath:evidence.path};
 }
 function verify({lid,slug,page,detail},tools){
  const seen=verifyPage({lid,slug,page},tools);
  if(seen.state!=='page_ok')return seen;
  const agree=LetterboxdRatedAdmission.movieDetailAgrees(detail,seen.tmdb,seen.title,seen.year);
  if(!agree.ok)return {state:'unresolved',reason:agree.reason};
  return {state:'verified',tmdb:seen.tmdb,title:seen.title,year:seen.year,filmPath:seen.filmPath};
 }

 async function sha256(value){
  const bytes=new TextEncoder().encode(JSON.stringify(value)),digest=new Uint8Array(await crypto.subtle.digest('SHA-256',bytes));
  return [...digest].map(byte=>byte.toString(16).padStart(2,'0')).join('');
 }

 const label=verdict=>({title:verdict.title,year:verdict.year,tmdb:verdict.tmdb});

 // The end-to-end budget of a step (review of PR #720): every network request is cut at the time left in the lease minus the reserve the canonical
 // writes need, and no write starts without that reserve. A cut request is a `timeout` pending, never a partial write.
 function budgeted(fetchImpl,remaining){
  const wrapped=async(url,init={})=>{
   const left=remaining()-WRITE_RESERVE_MS;
   if(!(left>1000))throw Object.assign(new Error('step budget exhausted'),{name:'TimeoutError'});
   const signals=[AbortSignal.timeout(left)];if(init&&init.signal)signals.push(init.signal);
   return fetchImpl(url,{...init,signal:typeof AbortSignal.any==='function'?AbortSignal.any(signals):signals[0]});
  };
  wrapped.coordinator=fetchImpl.coordinator;// AIR-604: the shared upstream cooldown rides along to the bounded fetches
  return wrapped;
 }
 // Positive evidence of one fenced admission unit. A skipped route, a no-unit answer or any failed/unknown/refused/deferred count is not an admission.
 function admissionConfirmed(out){
  if(!out||out.state!=='complete')return false;
  if(Number(out.failed||0)||Number(out.unknown||0)||Number(out.preflightFailed||0)||Number(out.refused||0)||Number(out.deferred||0))return false;
  return (Array.isArray(out.units)?out.units:[]).some(unit=>unit&&unit.kind==='film_admission'&&['applied','already','noop'].includes(unit.state));
 }

 // One id whose source is to be checked now. Returns {state:'verified'|'pending',reason,...}; a transport stop also returns `stop` so the step stops requesting.
 async function checkOne(env,{lid,slug},{clock,fetchImpl,remaining,lidOnlyRules=null}){
  if(typeof LetterboxdRatedCandidates==='undefined'||typeof LetterboxdIdentity==='undefined'||typeof LetterboxdRatedAdmission==='undefined')return {state:'pending',reason:'unavailable'};
  const net=budgeted(fetchImpl,remaining);
  const answer=result=>{const reason=pageReason(result);return {state:'pending',reason,...(classify(reason)==='transport'?{stop:true}:{}),...(Number.isFinite(result.until)?{until:result.until}:{})};};
  const page=await LetterboxdRatedCandidates.follow(net,lid);
  if(page.stop||page.review)return answer(page);
  // The film page must be the page of the Diary row's slug, with one movie id, before TMDB is asked at all.
  const seen=verifyPage({lid,slug,page},letterboxdPageTools());
  // AIR-673 / ADR 0217 (dormant): a page with NO movie id is tried as an H1 lid-only page, only when the caller injects the page rules (`lidOnlyRules`: tests and the owner's step 8; the shipped rules are EMPTY, so no page
  // can pass). The proof is the only thing handed on; the coordinator's `lid_only` kind admits, never this function.
  if(seen.state!=='page_ok'&&seen.reason==='tmdb_missing'&&lidOnlyRules&&typeof LetterboxdLidOnlyProof!=='undefined'){
   const evidence=LetterboxdIdentity.pageEvidence(page.html,page.landing,letterboxdPageTools());
   const proof=await LetterboxdLidOnlyProof.lidOnlyPageProof({lid,redirect:page.redirect,fetched:page,evidence,rules:lidOnlyRules,checkedAt:new Date().toISOString()});
   if(proof.admits===true)return {state:'lid_only',proof};
  }
  if(seen.state!=='page_ok')return {state:'pending',reason:seen.reason};
  const tmdb=seen.tmdb,found=await LetterboxdRatedCandidates.movieDetail(env,tmdb,net);
  if(found.stop||found.review)return answer(found);
  const verdict=verify({lid,slug,page,detail:found.detail},letterboxdPageTools());
  if(verdict.state!=='verified')return {state:'pending',reason:verdict.reason};
  // AIR-675 / ADR 0217 decision 8b: the ONE common normalized root of the checked page (`LetterboxdAttachRoot.attachRoot`: no route name, the normalized final page URL, the TMDB document fields the agreement compared). It is the causal root
  // of this check's EVIDENCE rows. The legacy `pageDigest` below is kept unchanged as the admission receipt's `evidenceSha256` (replay compatibility) and as route provenance on the evidence row (`sourceRef`); no historical receipt is rewritten.
  const pageDigest=await pageCheckDigest({lid,slug},verdict);
  const common=typeof LetterboxdAttachRoot==='undefined'?null:await LetterboxdAttachRoot.attachRoot({lid,slug,path:verdict.filmPath,tmdb:verdict.tmdb,title:verdict.title,year:verdict.year,finalUrl:String(page.landing?.href??page.landing),detail:found.detail});
  return {state:'verified',verdict,pageDigest,commonRoot:common?common.root:null};
 }
 // The page-check digest (ADR 0213 decision 2): the identity of the checked page content, the same for the Diary and the Watchlist caller checking the same page. It is the admission receipt's `evidenceSha256` and, handed over with
 // the link (AIR-618, ADR 0215 choice 0215-8b = C), the causal root of the claim's bridge evidence row. Only a check this very step performed has one: the bridge, repair and claim-retry paths below hand over none.
 const pageCheckDigest=({lid,slug},verdict)=>sha256({lid,slug,path:verdict.filmPath,tmdb:verdict.tmdb,title:verdict.title,year:verdict.year,source:'letterboxd_diary_page'});
 // The receipt entry, written only after the link intent is durable.
 async function writeReceipt(env,{lid,slug},verdict,clock,pageDigest){
  const verifiedAt=iso(clock()),evidenceSha256=pageDigest||await pageCheckDigest({lid,slug},verdict);
  return LetterboxdFacts.admitDiaryFilm(env,{lid,tmdb:verdict.tmdb,title:verdict.title,year:verdict.year,filmPath:verdict.filmPath,verifiedAt,evidenceSha256});
 }
 // items: [{lid,slug,queuedAt?,attempts?}] of one caller, in its order (the Ratings Diary phase: one Diary page, facts already durable; the Watchlist admission step: its due
 // ledger rows, with the queue time and the attempt count of each row). Pending entries that left the page, ids waiting in the backlog and ids deferred by an earlier
 // step are serviced here too, inside the same three-check budget. AIR-599 / ADR 0207 decision 4b:
 //  - every requested id gets an explicit outcome {checked, class, reason, retryAt, attempts, streak, terminal}; callers charge from it, never from timestamps;
 //  - the attempt count lives only in the shared entry and is charged once per real check (`gone` or `definite`), in the write that records the check;
 //  - due ids run in one stable order: link repairs and pending claims first, then by queue position (`queuedAt`, oldest first);
 //  - an id without an entry is not checked while the document is full of entries it may not evict: it goes to the bounded backlog (`cap_refused`).
 // route: 'ratings_diary' | 'watchlist_admission' (the caller whose step performs the check). Returns {labels,counts,outcomes}.
 async function resolve(env,items,{clock=()=>Date.now(),remaining:callerRemaining=()=>Infinity,fetchImpl:baseFetch=fetch,route='ratings_diary',lidOnlyRules=null}={}){
  // AIR-604 (ADR 0211 decision 5): the shared Letterboxd and TMDB cooldown. `off` and an unavailable state change nothing; an enforced cooldown stops the check as a transport stop `upstream_cooldown`, which costs no attempt.
  const diaryCoordinator=typeof UpstreamCooldown==='undefined'?null:(baseFetch.coordinator||UpstreamCooldown.createCoordinator(env,{caller:'letterboxd-identity:'+route,...(route==='watchlist_admission'?{letterboxdReadClass:'letterboxd:watchlist'}:{})}));
  const fetchImpl=diaryCoordinator&&!baseFetch.coordinator?diaryCoordinator.guard(baseFetch):baseFetch;
  const counts={considered:0,bridged:0,verified:0,repaired:0,pending:0,deferred:0,skipped:0,checked:0,transport:0,notNow:0,gone:0,definite:0,atCap:0,capRefused:0,backlogFull:0},labels=new Map(),outcomes=new Map();
  const now=clock();
  // AIR-599 (fourth review of PR #1009): the reservation expires at now+RESERVATION_MS. No effect of this step may begin or run on after that: the time left is also bounded by the reservation (less the write reserve and a
  // 15 s margin), whatever deadline the caller passed (`Infinity` by default), so an expired holder has already stopped when another caller can take the id over. At commit the holder's writes are bound to its reservation anyway.
  const remaining=()=>Math.min(callerRemaining(),now+RESERVATION_MS-15000-clock());
  // AIR-827 cutover transport: the shared bounded follow/movie reads, composed for the unified Diary adapter
  // on the SAME guarded budgeted fetch the live check uses, so the existing per-request coordinator guard/after
  // records every actual bounded response (real headers, Retry-After and challenge classification included);
  // the adapter's own peek gates before each request and its synthetic re-recording is suppressed by
  // `cooldownRecorded` on these answers. Live {stop/review} answers map onto the adapter's transport answers by
  // the same pageReason classes the live check uses. The check is counted here, at the actual follow, so
  // present/wait/retained-pair paths that never fetch never consume a source check.
  const plainObj=value=>!!value&&typeof value==='object'&&!Array.isArray(value);
  const diaryStopAnswer=reason=>{
   if(reason==='network_error')return {kind:'failure',cause:'network'};
   if(reason==='timeout')return {kind:'failure',cause:'timeout'};
   if(reason==='rate_limited'||reason==='upstream_cooldown')return {kind:'response',status:429,headers:{get:()=>null},html:''};
   if(reason==='forbidden'||reason==='challenge')return {kind:'response',status:403,headers:{get:()=>null},html:''};
   if(reason==='not_found')return {kind:'response',status:404,headers:{get:()=>null},html:''};
   if(reason==='upstream_5xx'||reason==='tmdb_unavailable')return {kind:'response',status:503,headers:{get:()=>null},html:''};
   return {kind:'failure',cause:'network'};
  };
  const SYSTEMIC_CODES=new Set(['letterboxd_admission_closed','letterboxd_admission_unavailable','film_person_not_open','film_person_held','film_person_fence','film_person_unavailable','film_person_generation_moved','letterboxd_epoch_fence','receipt_schema_missing','receipt_baseline_missing','receipt_operation_key_missing','receipt_operation_key_invalid']);
  const diaryTransport=diaryCoordinator&&typeof LetterboxdDiaryAdmission!=='undefined'&&typeof letterboxdPageTools==='function'?{
   authorized:true,scope:'letterboxd',
   follow:async({lid})=>{
    if(!checked.has(lid)){checked.add(lid);counts.checked++;fetched++;}
    const fetchedPage=await LetterboxdRatedCandidates.follow(budgeted(fetchImpl,remaining),lid);
    if(!plainObj(fetchedPage))return {kind:'failure',cause:'network'};
    if(fetchedPage.stop==='oversized')return {kind:'response',status:200,headers:{get:()=>null},html:'',finalUrl:'https://letterboxd.com/',cooldownRecorded:true};
    if(fetchedPage.stop){
     if(pageReason(fetchedPage)==='challenge')return {kind:'response',status:200,headers:{get:()=>null},html:'<html><head><title>Just a moment...</title></head><body>cf-chl</body></html>',finalUrl:'https://letterboxd.com/film/'+lid+'/',cooldownRecorded:true};
     return {...diaryStopAnswer(pageReason(fetchedPage)),cooldownRecorded:true};
    }
    if(fetchedPage.review){
     if(fetchedPage.review==='fetch_failed'&&Number.isInteger(fetchedPage.status))return {kind:'response',status:fetchedPage.status,headers:{get:()=>null},html:'',cooldownRecorded:true};
     return {kind:'response',status:200,headers:{get:()=>null},html:'',finalUrl:'https://letterboxd.com/',cooldownRecorded:true};
    }
    if(typeof fetchedPage.html!=='string'||!fetchedPage.landing)return {kind:'response',status:200,headers:{get:()=>null},html:'',finalUrl:'https://letterboxd.com/',cooldownRecorded:true};
    return {kind:'response',status:200,headers:{get:()=>null},html:fetchedPage.html,finalUrl:String(fetchedPage.landing.href??fetchedPage.landing),followCode:lid,cooldownRecorded:true};
   },
   movieDetail:async({tmdb})=>{
    const fetched=await LetterboxdRatedCandidates.movieDetail(env,tmdb,budgeted(fetchImpl,remaining));
    if(!plainObj(fetched))return {kind:'failure',cause:'network'};
    if(fetched.stop==='oversized')return {kind:'response',status:200,headers:{get:()=>null},detail:null,cooldownRecorded:true};
    if(fetched.stop)return {...diaryStopAnswer(pageReason(fetched)),cooldownRecorded:true};
    if(fetched.review)return {kind:'response',status:Number.isInteger(fetched.status)?fetched.status:200,headers:{get:()=>null},detail:null,cooldownRecorded:true};
    return {kind:'response',status:200,headers:{get:()=>null},detail:fetched.detail,cooldownRecorded:true};
   },
   tvDetail:async({tmdb})=>{
    const fetched=await LetterboxdRatedCandidates.tvDetail(env,tmdb,budgeted(fetchImpl,remaining));
    if(!plainObj(fetched))return {kind:'failure',cause:'network'};
    if(fetched.stop==='oversized')return {kind:'response',status:200,headers:{get:()=>null},detail:null,cooldownRecorded:true};
    if(fetched.stop)return {...diaryStopAnswer(pageReason(fetched)),cooldownRecorded:true};
    if(fetched.review)return {kind:'response',status:Number.isInteger(fetched.status)?fetched.status:200,headers:{get:()=>null},detail:null,cooldownRecorded:true};
    return {kind:'response',status:200,headers:{get:()=>null},detail:fetched.detail,cooldownRecorded:true};
   },
  }:null;
  const watchlistTransport=diaryCoordinator&&typeof WatchlistAdmissionUnified!=='undefined'&&typeof letterboxdPageTools==='function'?{
   follow:async({lid})=>{
    if(!checked.has(lid)){checked.add(lid);counts.checked++;fetched++;}
    const fetchedPage=await LetterboxdRatedCandidates.follow(budgeted(fetchImpl,remaining),lid);
    if(!plainObj(fetchedPage))return {stop:'network_error',network:true};
    if(typeof fetchedPage.html==='string'&&fetchedPage.landing)return {...fetchedPage,followCode:lid};
    return fetchedPage;
   },
   movieDetail:async({tmdb})=>LetterboxdRatedCandidates.movieDetail(env,tmdb,budgeted(fetchImpl,remaining)),
   tvDetail:async({tmdb})=>LetterboxdRatedCandidates.tvDetail(env,tmdb,budgeted(fetchImpl,remaining)),
  }:null;
  const ISO_TIME=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/;
  const page=[...new Map((items||[]).filter(item=>item&&LID.test(String(item.lid||''))).map(item=>[item.lid,{lid:item.lid,slug:typeof item.slug==='string'&&SLUG.test(item.slug)?item.slug:null,onPage:true,queuedAt:ISO_TIME.test(String(item.queuedAt||''))?item.queuedAt:iso(now),sourceQueuedAt:ISO_TIME.test(String(item.queuedAt||''))?item.queuedAt:null,firstSeenSnapshotId:typeof item.firstSeenSnapshotId==='string'?item.firstSeenSnapshotId:null,firstSeenVersion:Number.isInteger(item.firstSeenVersion)?item.firstSeenVersion:null,seed:Number.isInteger(item.attempts)&&item.attempts>0?Math.min(item.attempts,MAX_ATTEMPTS):0,reason:typeof item.reason==='string'&&item.reason?item.reason.slice(0,60):null,guard:Array.isArray(item.guard)&&typeof item.guard[0]==='string'&&Array.isArray(item.guard[1])?item.guard:null}])).values()];
  const notNowAll=reason=>{for(const item of page)outcomes.set(item.lid,{checked:false,class:'not_now',reason,retryAt:null,attempts:null,streak:null,terminal:false,envelopePending:true});};
  // AIR-602 / ADR 0207 decision 1: the admission marker is read FRESH before anything else. Under `closed` (and while it cannot be read) every id of this step is not-now and NOTHING is written: no source request,
  // no reservation, no entry, no backlog record (the reasons are not-now: no attempt, the place is kept, no ageing). `r2`, and an absent marker (the migration is not applied), run the code below unchanged.
  let admissionAtD1=false;
  if(typeof LetterboxdAdmissionAuthority!=='undefined'){
   let admission;
   try{admission=await LetterboxdAdmissionAuthority.admissionRouteNow(env);}catch{notNowAll('admission_unavailable');return {labels,outcomes,counts:{...counts,skipped:page.length}};}
   if(admission.route==='closed'){notNowAll('admission_closed');return {labels,outcomes,counts:{...counts,skipped:page.length}};}
   admissionAtD1=admission.route==='d1'&&typeof LetterboxdAdmissionD1!=='undefined';
  }
  let stored;
  try{stored=await LetterboxdFacts.readDiaryIdentity(env);}catch{notNowAll('unavailable');return {labels,outcomes,counts:{...counts,skipped:page.length}};}
  const backlogIds=stored.backlog&&typeof stored.backlog==='object'?stored.backlog:{};
  const onPage=new Set(page.map(item=>item.lid));
  // An id waiting in the backlog keeps the queue time it had there.
  for(const item of page)if(backlogIds[item.lid]){if(ISO_TIME.test(String(backlogIds[item.lid].queuedAt||''))&&String(backlogIds[item.lid].queuedAt)<item.queuedAt)item.queuedAt=backlogIds[item.lid].queuedAt;item.fromBacklog=true;item.seed=Math.max(item.seed||0,Number(backlogIds[item.lid].attempts)||0);}
  // A link intent (`linking`, or a `link_failed` bridge) is a local repair: it is served at once, before source retries, whatever its source-attempt count or slug.
  const repair=entry=>entry&&LINK_REASONS.has(entry.reason);
  const claimDue=entry=>entry&&entry.reason===CLAIM_REASON&&TMDB.test(String(entry.tmdb||''))&&Date.parse(entry.nextAttemptAt)<=now;
  const first=entry=>!!(repair(entry)||claimDue(entry));
  const queuePos=entry=>String(entry?.queuedAt||entry?.lastAttemptAt||entry?.nextAttemptAt||'');
  const reservedActive=entry=>!!entry&&!!entry.reservation&&Date.parse(entry.reservation.until)>now;
  const dueAll=Object.entries(stored.films).filter(([lid,entry])=>!onPage.has(lid)&&entry&&entry.reason!=='owner_dismissed'&&!reservedActive(entry)&&(claimDue(entry)||(repair(entry)||typeof entry.slug==='string'&&SLUG.test(entry.slug)&&Date.parse(entry.nextAttemptAt)<=now)))
   .sort(([,x],[,y])=>first(x)!==first(y)?(first(x)?-1:1):queuePos(x)<queuePos(y)?-1:queuePos(x)>queuePos(y)?1:0);
  // ADR 0252 decision 6: the attempt cap ends nothing (an entry past it stays due at the last backoff tier). Decision 10, fairness: entries past the former cap share the oldest-first queue and the per-step limit with the
  // healthy ones; they may take at most half of the slots while healthy due entries exist, and every slot the healthy ones do not need.
  const worn=entry=>(Number(entry?.attempts)||0)>=MAX_ATTEMPTS&&!first(entry);
  const dueLimit=STEP_LIMIT*2,wornDue=dueAll.filter(([,entry])=>worn(entry)),healthyDue=dueAll.filter(([,entry])=>!worn(entry));
  const wornTake=Math.min(wornDue.length,Math.floor(dueLimit/2)),healthyTake=healthyDue.slice(0,dueLimit-wornTake);
  const due=[...healthyTake,...wornDue.slice(0,dueLimit-healthyTake.length)]
   .sort(([,x],[,y])=>first(x)!==first(y)?(first(x)?-1:1):queuePos(x)<queuePos(y)?-1:queuePos(x)>queuePos(y)?1:0).map(([lid,entry])=>({lid,slug:entry.slug,onPage:false,queuedAt:queuePos(entry)}));
  // The capacity of the document: every entry it may not evict (all but `owner_dismissed`) holds a place.
  const cap=Number.isInteger(LetterboxdFacts.DIARY_IDENTITY_CAP)?LetterboxdFacts.DIARY_IDENTITY_CAP:200;
  let slots=cap-Object.values(stored.films).filter(entry=>entry&&entry.reason!=='owner_dismissed').length;
  // Backlog ids enter before new page ids when capacity returns, oldest first. An id the backlog holds that already has an entry is removed from the backlog.
  const backlogRemove=[],backlogAdd={};
  for(const lid of Object.keys(backlogIds))if(stored.films[lid])backlogRemove.push(lid);
  const intake=Object.entries(backlogIds).filter(([lid])=>!stored.films[lid]&&!onPage.has(lid)&&LID.test(lid)).sort(([,x],[,y])=>String(x.queuedAt)<String(y.queuedAt)?-1:1)
   .slice(0,Math.max(0,Math.min(slots,STEP_LIMIT*2))).map(([lid,item])=>({lid,slug:typeof item.slug==='string'&&SLUG.test(item.slug)?item.slug:null,onPage:false,fromBacklog:true,queuedAt:String(item.queuedAt||iso(now)),seed:Math.max(0,Number(item.attempts)||0)}));
  const order=item=>{const prior=stored.films[item.lid];return {first:first(prior)?0:1,pos:prior?queuePos(prior):item.queuedAt};};
  const ranked=[...page,...due,...intake].map((item,index)=>({item,index,...order(item)})).sort((x,y)=>x.first-y.first||(x.pos<y.pos?-1:x.pos>y.pos?1:0)||x.index-y.index).map(entry=>entry.item);
  // ADR 0252 decision 10, fairness at the check slots: at most half of the step's checks go to entries past the former cap while healthy ones wait; the rest follow them in the same oldest-first order.
  const wornSlots=Math.floor(STEP_LIMIT/2);
  let wornSeen=0;const wornLater=[];
  const wanted=[];
  for(const item of ranked){if(worn(stored.films[item.lid])){if(wornSeen<wornSlots){wornSeen++;wanted.push(item);}else wornLater.push(item);}else wanted.push(item);}
  wanted.push(...wornLater);
  if(!wanted.length){if(backlogRemove.length)await LetterboxdFacts.updateDiaryIdentity(env,{backlogRemove,expectBacklog:Object.fromEntries(backlogRemove.map(lid=>[lid,JSON.stringify(backlogIds[lid])])),expect:Object.fromEntries(backlogRemove.map(lid=>[lid,JSON.stringify(stored.films[lid])]))}).catch(()=>null);return {labels,outcomes,counts};}
  let links;
  try{links=await LetterboxdFacts.diaryLinks(env,wanted.map(item=>item.lid));}catch{notNowAll('unavailable');return {labels,outcomes,counts:{...counts,skipped:wanted.length}};}
  const fences=new Map();
  const set={},clear=[],claimPairs=[],checked=new Set(),settled=new Map();let fetched=0,stopped=false,gate=null;
  // AIR-599 (review of PR #1009): every write of this step is bound to the entry as this step READ it. `base` is that state per id (a JSON text, or null when there was no entry) and moves only with this step's own
  // successful intent write; the document's compare-and-swap installs a replacement for an id only while the stored entry still equals its base. An owner `requeue` or `dismiss`, or another caller's check, that landed
  // while this step waited on the source is therefore never overwritten by a stale absolute replacement (that outcome is `entry_changed`: not now, no attempt).
  const base=new Map(Object.entries(stored.films).map(([id,entry])=>[id,JSON.stringify(entry)]));
  const expectOf=lids=>Object.fromEntries([...lids].map(lid=>[lid,base.get(lid)??null]));
  // The backlog records as this step read them, and the check reservations this step holds.
  const baseB=Object.fromEntries(Object.entries(backlogIds).map(([id,record])=>[id,JSON.stringify(record)]));
  const mine=new Map();
  // AIR-599 (fifth review of PR #1009): the env an EFFECT commits through carries its reservation (`effectGuard`): every Ratings or canonical batch of the effect asserts that the shared check document still holds this check
  // id, so an effect whose reservation was released, taken over or voided by an owner action (also after the reservation expired) is refused at commit. No reservation, no effect.
  const guarded=lid=>{const guard=mine.has(lid)?LetterboxdFacts.reservationGuard(mine.get(lid)):null;return guard?{...env,effectGuard:guard}:null;};
  const effectEnv=async lid=>{
   const held=guarded(lid);if(!held)return null;
   const db=env&&typeof env.prepare==='function'?env:env?.DB;
   if(db&&typeof PersonalGuards!=='undefined'&&typeof PersonalGuards.stageCReservationGuard==='function')held.effectGuard=await PersonalGuards.stageCReservationGuard(db,held.effectGuard);
   return held;
  };
  // A local effect (a trusted-bridge link, a link repair) needs no lease budget, but never starts once the reservation window is spent.
  const late=()=>clock()>=now+RESERVATION_MS-15000;
  // The ledger-row token guards of the items whose budget a write applies (each once): a seed read before an owner action is never installed after it.
  const guardsOf=lids=>{const seen={},out=[];for(const lid of lids){const guard=wanted.find(item=>item.lid===lid)?.guard;if(guard&&!seen[lid]){seen[lid]=true;out.push(guard);}}return out;};
  try{gate=await CanonicalCatalogReader.catalogReaderGate(env);}catch{gate=null;}
  const open=!!gate&&gate.mode==='d1'&&gate.state==='open';
  const newCheckId=()=>typeof crypto!=='undefined'&&typeof crypto.randomUUID==='function'?crypto.randomUUID():String(now)+'-'+Math.random().toString(36).slice(2,12);
  // The one place an entry is written from an outcome. Only `gone` and `definite` charge an attempt (with a fresh check id); `transport` raises the streak and backs off;
  // `not_now` and a link intent keep the count and are due again at the next run. The queue position is never changed.
  // The ids this step recorded from a TYPED unclassified result of the adapter (carried through the existing in-step metadata, never persisted): their reported outcome says `unclassified` even when the reason's name overlaps a known inventory.
  const typedUnclassified=new Set();
  const dueOf=entry=>!entry?false:(entry.reason==='linking'?entry.evidenceDue===true:entry.intent?.evidenceDue===true);
  const record=(item,reason,{tmdb=null,until=null,admissionEnvelope=null,forceClass=null,unclassified=false}={})=>{
   if(unclassified===true)typedUnclassified.add(item.lid);
   const cur=set[item.lid]||stored.films[item.lid]||null,cls=forceClass||classify(reason),intent=LINK_REASONS.has(reason)||reason===CLAIM_REASON;
   // AIR-602 (review of PR #1018): the movie this id's own durable record named (a `linking` intent, or the `intent` an earlier not-now outcome carried) survives every outcome except the one that
   // settles it (`source_changed`): a wait, a transport stop or an unknown answer never discards it.
   const carried=reason==='source_changed'?null:(cur&&cur.reason==='linking'&&TMDB.test(String(cur.tmdb||''))?String(cur.tmdb):(TMDB.test(String(cur?.intent?.tmdb||''))?String(cur.intent.tmdb):null));
   const carriedLid=reason==='source_changed'||reason==='lid_only_intent'?null:lidIntentOf(cur);
   const before=Math.max(cur?Number(cur.attempts)||0:0,item.seed||0),streakBefore=Number(cur?.streak)||0;
   let attempts=before,streak=streakBefore,next=now,checkId=cur?.checkId||null;
   if(intent||cls==='not_now'){/* no attempt, place kept; due at the next run, but an UNCLASSIFIED reason (no typed class from the adapter) waits the fixed last-tier delay */if(!intent&&((!forceClass&&unclassifiedReason(reason))||unclassified===true))next=now+unclassifiedDelay();}
   else if(cls==='transport'){streak=streakBefore+1;next=Math.max(now+transportDelayMs(streak),Number.isFinite(until)?until:0);}// AIR-604: the later of the local backoff and the shared cooldown end
   else{attempts=before+1;streak=0;next=now+reviewDelayMs(attempts);checkId=cur?.reservation?.checkId||newCheckId();}
   set[item.lid]={reason:String(reason).slice(0,64),class:intent?'intent':cls,slug:item.slug||cur?.slug||null,attempts,streak,queuedAt:(cur&&queuePos(cur))||item.queuedAt||iso(now),lastAttemptAt:iso(now),nextAttemptAt:iso(next),route,...(checkId?{checkId}:{}),...(carriedLid?{lidIntent:{proofDigest:carriedLid}}:{}),...(tmdb?{tmdb:String(tmdb)}:{}),...(cur?.requeued?{requeued:cur.requeued}:{}),...(carried?{intent:{tmdb:carried,...(dueOf(cur)?{evidenceDue:true}:{})},...(cur?.pendingEvidence?{pendingEvidence:cur.pendingEvidence}:{})}:{}),...(admissionEnvelope?{admissionEnvelope}:{})};
   counts.pending++;
  };
  // An id this step could not reach is kept for the next ordinary step (due now, attempts unchanged), never dropped. A new id gets its entry (and its place in the queue).
  // An entry this step reserved and then did not use is released at once (the same entry without its reservation), so a deferral never blocks the id for the reservation's lifetime.
  const release=item=>{const cur=stored.films[item.lid];if(mine.has(item.lid)&&cur&&!set[item.lid]){const {reservation:_released,...rest}=cur;set[item.lid]=rest;}};
  const committedIds=new Set(),attemptedIds=new Set(),unknownIds=new Set();
  const defer=(item,prior)=>{release(item);counts.deferred++;if(!prior&&(item.slug||item.fromBacklog))set[item.lid]={reason:'deferred',class:'not_now',slug:item.slug||null,attempts:item.seed||0,streak:0,queuedAt:item.queuedAt||iso(now),lastAttemptAt:null,nextAttemptAt:iso(now)};};
  // An id without an entry takes a place in the document before anything is checked for it; when there is none left it waits in the backlog, recoverable and counted.
  const place=item=>{
   if(stored.films[item.lid]||set[item.lid])return true;
   if(slots>0){slots--;return true;}
   backlogAdd[item.lid]={slug:item.slug||null,queuedAt:item.queuedAt||iso(now),attempts:item.seed||0};counts.capRefused++;
   outcomes.set(item.lid,{checked:false,class:'not_now',reason:'diary_cap',retryAt:null,attempts:item.seed||0,streak:0,terminal:false});
   return false;
  };
  // Before the first non-atomic effect (receipt, admission, alias, record link, projection) a bounded link intent is made durable, so a kill or a lost final write
  // after a partial commit leaves an entry that a later ordinary step repairs (review of PR #720). If it cannot be written, nothing is written (fail closed). No attempt is charged here.
  const intend=async(item,tmdb)=>{
   const due=!item.bridged; // a trusted-bridge intent performs no check, so it owes no evidence
   const cur=stored.films[item.lid]||null;
   const value={reason:'linking',class:'intent',...(admissionAtD1&&due?{evidenceDue:true}:{}),slug:item.slug||null,tmdb:String(tmdb),attempts:Math.max(cur?Number(cur.attempts)||0:0,item.seed||0),streak:Number(cur?.streak)||0,queuedAt:(cur&&queuePos(cur))||item.queuedAt||iso(now),lastAttemptAt:iso(now),nextAttemptAt:iso(now),route,...(cur?.reservation?{reservation:cur.reservation}:{})};
   try{
    const out=await LetterboxdFacts.updateDiaryIdentity(env,{set:{[item.lid]:value},expect:expectOf([item.lid])});
    if(out?.refused?.includes(item.lid)||out?.conflicts?.includes(item.lid))return false;
    stored.films[item.lid]=value;base.set(item.lid,JSON.stringify(value));return true;
   }catch{counts.persistFailed=1;return false;}
  };
  // AIR-559 (review of PR #966): the bridge-to-claim HANDOFF. Historical repair only: a pair whose Ratings link is durable and whose lid claim is not yet
  // proved. Live unified LID-first admission writes the claim in the S2 batch and does not hand off (ADR 0241 decision 10). While the claim module is
  // active, a repaired already-linked pair does not lose its durable intent: in the same compare-and-swap that removes the link intent, it becomes a
  // `claim_pending` entry for that exact pair (attempts 0, due now), and that entry is removed only after the claim step proved the claim (written or
  // already). Inactive: the entry is cleared as before and nothing about claims is stored.
  const claimLive=typeof CanonicalLetterboxdClaim!=='undefined'&&CanonicalLetterboxdClaim.LETTERBOXD_CLAIM_ACTIVATED===true;
  // ADR 0241 decision 10: a live unified LID-first commit already wrote the lid claim. Identity settles without a Ratings
  // link. Personal Ratings (`bridgeDiaryFilm`) is a best-effort write after that commit and never fails the claim.
  const settleUnifiedLidClaim=async(item,tmdb,src)=>{
   const id=item.lid;
   counts.verified++;
   settled.set(id,'verified');
   clear.push(id);
   const tv=src?.pair?.scheme==='tmdb_tv'||src?.scheme==='tmdb_tv';
   labels.set(id,{title:src?.pair?.title??src?.title??null,year:src?.pair?.year??src?.year??null,tmdb,...(tv?{scheme:'tmdb_tv'}:{})});
   if(tv)return;
   try{
    if(late()||!guarded(id))return;
    await LetterboxdFacts.bridgeDiaryFilm(await effectEnv(id),{lid:id,tmdb});
   }catch{/* Personal Ratings is independent of the verified lid claim */}
  };
  // `root` (AIR-618): the page-check digest of a check THIS step performed and verified for this pair, handed over with the link; the other callers of `handoff` made no check here and pass none (rootless).
  const handoff=(lid,tmdb,root=null)=>{
   claimPairs.push({lid,tmdb:String(tmdb),...(root?{root}:{})});
   const cur=stored.films[lid];
   if(claimLive)set[lid]={reason:CLAIM_REASON,class:'intent',slug:null,tmdb:String(tmdb),attempts:0,streak:0,queuedAt:(cur&&queuePos(cur))||iso(now),lastAttemptAt:iso(now),nextAttemptAt:iso(now)};
   else clear.push(lid);
  };
  // The reservation (see RESERVATION_MS): one compare-and-swap that, for an id taken from the backlog or new to the document, also creates its entry and removes its backlog record, bound to what this step read of BOTH.
  // -> 'ok' | 'conflict' (the entry or backlog record moved: an owner action, another caller's check or intake) | 'refused' (no place: the id stays in the backlog) | 'error'.
  const reserve=async(item,prior)=>{
   const lid=item.lid,eff=Math.max(Number(prior?.attempts)||0,item.seed||0),fromBacklog=Object.hasOwn(baseB,lid);
   const reservation={checkId:newCheckId(),until:iso(now+RESERVATION_MS),route};
   const entry=prior?{...prior,attempts:eff,slug:item.slug||prior.slug||null,reservation}:{reason:'checking',class:'not_now',slug:item.slug||null,attempts:eff,streak:0,queuedAt:item.queuedAt||iso(now),lastAttemptAt:null,nextAttemptAt:iso(now),route,reservation};
   try{
    const out=await LetterboxdFacts.updateDiaryIdentity(env,{set:{[lid]:entry},expect:expectOf([lid]),expectBacklog:{[lid]:baseB[lid]??null},backlogRemove:fromBacklog?[lid]:[],backlogOnRefuse:{[lid]:{slug:item.slug||null,queuedAt:item.queuedAt||iso(now),attempts:eff}},extra:item.guard?[item.guard]:[]});
    if(out?.conflicts?.includes(lid))return 'conflict';
    if(out?.refused?.includes(lid))return 'refused';
    stored.films[lid]=entry;base.set(lid,JSON.stringify(entry));delete baseB[lid];mine.set(lid,reservation.checkId);
    return 'ok';
   }catch(error){
    // Contention is a moved document or a moved ledger row token (the guard): somebody changed what this step read. Nothing was written.
    if(error&&error.code==='write_contention')return 'conflict';
    counts.persistFailed=1;return 'error';
   }
  };
  // The reservation for an id about to have an EFFECT (a source check, or a link made from a trusted bridge or a confirmed admission): false, with the outcome recorded, when it cannot be taken.
  const take=async(item,prior)=>{
   const taken=await reserve(item,prior);
   if(taken==='ok')return true;
   // A refused/contended/failed reservation proves nothing about the durable entry (a competitor may have installed a
   // tag after this step's read): the id is UNKNOWN for the obligation accounting, never inferred absent from the old snapshot.
   unknownIds.add(item.lid);
   if(taken==='conflict'){counts.entryChanged=(counts.entryChanged||0)+1;outcomes.set(item.lid,{checked:false,class:'not_now',reason:'entry_changed',retryAt:null,attempts:null,streak:null,terminal:false,envelopePending:true});}
   else if(taken==='refused'){counts.capRefused++;outcomes.set(item.lid,{checked:false,class:'not_now',reason:'diary_cap',retryAt:null,attempts:item.seed||0,streak:0,terminal:false,envelopePending:true});}
   else counts.deferred++;
   return false;
  };
  // AIR-602 / ADR 0207 decisions 2 to 4 and 4b, at the marker mode `d1` (review of PR #1018): the D1 coordinator runs FIRST. Its protocol reconciles the key's history before anything else (a live attempt waits, every
  // other unresolved attempt is abandoned, an applied attempt is validated against current state), and only then asks `reacquire` for the REAL bounded source check, so an id whose earlier attempt already proves the
  // work is finished WITHOUT a fetch and without fresh evidence. The writer's own durable intent (a `linking` entry, or the `intent` carried by a not-now outcome) is never overwritten by the movie of a new check: the
  // coordinator compares them and answers `source_changed`. A terminal outcome writes this writer's state through `finalize` with the history guard IN the same D1 batch, so it cannot settle against stale history.
  // The durable LID-only intent of an entry (AIR-673): the `lid_only_intent` entry itself, or the `lidIntent` a not-now outcome carried over. Like the TMDB intent it is preserved on wait and transport, and a new check is compared to it before anything changes.
  const lidIntentOf=entry=>!entry?null:(entry.reason==='lid_only_intent'&&/^[0-9a-f]{64}$/.test(String(entry.proofDigest||''))?String(entry.proofDigest):(/^[0-9a-f]{64}$/.test(String(entry.lidIntent?.proofDigest||''))?String(entry.lidIntent.proofDigest):null));
  const intentOf=entry=>!entry?null:(entry.reason==='linking'&&TMDB.test(String(entry.tmdb||''))?String(entry.tmdb):(TMDB.test(String(entry.intent?.tmdb||''))?String(entry.intent.tmdb):null));
  const D1_TERMINAL={other_code:'other_code',conflict:'admission_conflict',source_changed:'source_changed'};
  // AIR-673 / ADR 0217 decision 9 (dormant: only a page that passes the INJECTED H1 rules reaches it). The durable intent is written first (`lid_only_intent`, `kind: 'lid_only'`, no movie, the proof digest); the coordinator's
  // `lid_only` kind then admits (or settles, on a replay) under the common key; the entry is cleared and the lid's label is returned ONLY while the current ownership holds (`lidOwned`, asserted below).
  const lidOwned=new Map(),ownerStatements=new Map(),ownershipLost=new Set();
  const intendLidOnly=async(item,proofDigest)=>{
   const cur=stored.films[item.lid]||null;
   const value={reason:'lid_only_intent',class:'intent',kind:'lid_only',tmdb:null,proofDigest,slug:item.slug||null,attempts:Math.max(cur?Number(cur.attempts)||0:0,item.seed||0),streak:Number(cur?.streak)||0,queuedAt:(cur&&queuePos(cur))||item.queuedAt||iso(now),lastAttemptAt:iso(now),nextAttemptAt:iso(now),route,...(cur?.reservation?{reservation:cur.reservation}:{})};
   try{
    const out=await LetterboxdFacts.updateDiaryIdentity(env,{set:{[item.lid]:value},expect:expectOf([item.lid])});
    if(out?.refused?.includes(item.lid)||out?.conflicts?.includes(item.lid))return false;
    stored.films[item.lid]=value;base.set(item.lid,JSON.stringify(value));return true;
   }catch{counts.persistFailed=1;return false;}
  };
  const settleLidOnlyPage=async(item,prior,proofResult,finalize)=>{
   const lid=item.lid,proof=proofResult.proof;
   if(late()||!guarded(lid)){defer(item,prior);return;}
   if(!(await intendLidOnly(item,proof.proofDigest))){release(item);counts.deferred++;return;}
   let admitted;
   try{
    admitted=await LetterboxdAdmissionD1.admitVerifiedLidOnly(await effectEnv(lid),{lid,route,finalize,...(lidIntentOf(prior)===proof.proofDigest?{intent:{proofDigest:proof.proofDigest}}:{}),reacquire:async()=>{try{return {ok:true,proof,links:await LetterboxdFacts.linksObservation(env,lid)};}catch{return {ok:false,reason:'source_unavailable'};}},now:()=>iso(clock())});
   }catch(error){record(item,error?.code==='admission_identity_held'||error?.reason?'admission_held':ADMISSION_NOT_NOW[error?.code]||'deferred');return;}
   if((admitted.outcome==='admitted_lid_only'||admitted.outcome==='present_lid_only')&&typeof admitted.id==='string'){
    counts.verified++;settled.set(lid,'lid_only');clear.push(lid);
    // REPLAY (its own applied receipt must stand) for a newly applied attempt or a replay validated against its own intent; PRESENT (ownership alone) for a Film another route proved.
    const own=admitted.outcome==='admitted_lid_only'||admitted.ownReplay===true;
    lidOwned.set(lid,{filmId:admitted.id,proofDigest:proof.proofDigest,requestId:own?admitted.requestId||null:null,replay:own});
    labels.set(lid,{title:null,year:null,tmdb:null,lidOnly:true});
    return;
   }
   if(admitted.outcome==='wait'){defer(item,prior);return;}
   // A mismatch or a conflict is written through the SAME fenced finalization as the TMDB path (the history guard rides in that batch); an explicit `source_changed` is never collapsed into an uncharged deferral.
   if(admitted.outcome==='source_changed'||admitted.outcome==='conflict'){if(admitted.finalized)return;record(item,admitted.outcome==='conflict'?'admission_conflict':'source_changed');return;}
   record(item,admitted.outcome==='held'||admitted.outcome==='redirect'?'admission_held':'deferred');
  };
  // AIR-827 cutover (owner option A, 2026-12-08): the Diary route admits through the unified S2 coordinator
  // (LetterboxdDiaryAdmission) instead of the older one-key coordinator. The shared check, budget gates,
  // reservation (take/checkId), effectGuard, entry token CAS and Personal handoff around this branch are the
  // existing ones, unchanged; the branch predicate is NOT claimed as a fence against an in-flight previous-version
  // invocation (owner-accepted straggler risk, ADR 0241 amendment of 2026-12-08): ownership/atomicity stay with
  // the run lease, the check reservation, coordinator receipts and D1 constraints. Legacy obligations are read
  // FIRST by the existing path below (a stored legacy pendingEvidence input or a lid-only intent is never
  // reinterpreted here), and the retained envelope is the ACTUAL returned pair/evidence/source as one tagged
  // object in the existing entry — never reconstructed from the mutable slug/intent/root, and never mixed with
  // the legacy pendingEvidence format.
  const resolveAtD1Unified=async(item,prior)=>{
   const lid=item.lid,intended=intentOf(prior),slug=item.slug||prior?.slug||null;
   const tagged=plainObj(prior?.admissionEnvelope)&&prior.admissionEnvelope.v===1?prior.admissionEnvelope:null;
   const envU=late()?null:await effectEnv(lid);
   if(!envU){defer(item,prior);return;}
   // the ACTUAL returned envelope, tagged verbatim — never reconstructed from mutable entry fields
   const persistEnvelope=(pair,evidence,source,reason='deferred')=>record(item,reason,{admissionEnvelope:{v:1,pair,evidence,source:source??null}});
   const linkSettled=async(tmdb,src)=>{
    await settleUnifiedLidClaim(item,tmdb,src);
   };
   let out;
   try{
    if(tagged){
     // retained-pair recovery: resubmitted through S2's pair-known entry before any source request
     out=await LetterboxdDiaryAdmission.admitDiaryUnified(envU,{lid,slug,transport:diaryTransport,tools:letterboxdPageTools(),cooldown:diaryCoordinator,now:()=>iso(clock()),fenceOldWriter:async()=>true,envelope:tagged,...(intended?{intendedTmdb:intended}:{})});
    }else{
     if(stopped||WRITE_RESERVE_MS>remaining()){defer(item,prior);return;}
     out=await LetterboxdDiaryAdmission.admitDiaryUnified(envU,{lid,slug,transport:diaryTransport,tools:letterboxdPageTools(),cooldown:diaryCoordinator,now:()=>iso(clock()),fenceOldWriter:async()=>true,...(intended?{intendedTmdb:intended}:{})});
    }
   }catch(error){
    if(error&&error.pendingPair)persistEnvelope(error.pendingPair,error.pendingEvidence,error.source);
    else if(tagged)persistEnvelope(tagged.pair,tagged.evidence,tagged.source);
    else record(item,error?.code==='admission_identity_held'||error?.reason?'admission_held':ADMISSION_NOT_NOW[error?.code]||'deferred');
    // a systemic failure (moved/closed marker, lost fence, unavailable database) stops NEW source checks in
    // this step, exactly as a transport stop does — it is not a per-item outcome to charge and move past
    if(SYSTEMIC_CODES.has(String(error?.code)))stopped=true;
    return;
   }
   if(out.stop||out.detail?.stop)stopped=true;
   switch(out.outcome){
    case 'admitted':case 'attached':case 'present':{
     // the actual verified TMDB: the committed pair, the retained proof, or the CURRENT canonical owner read
     // back through the bridge — never the durable intent or the Personal links index as proof (a
     // present-from-D1 outcome may carry only the owner id, for a pair this step never checked)
     let tmdb=String(out.tmdb||out.pair?.tmdb||out.pendingPair?.tmdb||'');
     const tv=out.pair?.scheme==='tmdb_tv'||out.pendingPair?.scheme==='tmdb_tv'||out.scheme==='tmdb_tv';
     let tvSeen=tv;
     if(!TMDB.test(tmdb)){
      const bridge=await CanonicalCatalogReader.catalogFilmIdentityBridge(env,lid).catch(()=>null);
      if(bridge?.state==='ok'&&(!out.id||!bridge.filmId||bridge.filmId===out.id)){
       if(bridge.tmdb)tmdb=String(bridge.tmdb);
       else if(bridge.tmdbTv){tmdb=String(bridge.tmdbTv);tvSeen=true;}
      }
     }
     if(!TMDB.test(tmdb)){record(item,'deferred');return;}
     if(intended!==null&&tmdb!==intended){record(item,'source_changed');return;}
     // the durable verified intent is persisted before the first non-atomic effect of this path (the link);
     // the admission itself is S2's one atomic batch, so no intent window precedes it
     await linkSettled(tmdb,tvSeen?{...out,scheme:'tmdb_tv',pair:{...(out.pair||{}),scheme:'tmdb_tv'}}:out);return;
    }
    case 'conflict':{
     // A conflict is a mutable canonical decision, never a success and never a stale charge: the catalog
     // bridge reads claims only (no admission row, eligible evidence, ledger veto or retirement), so it can
     // neither prove success nor bound this decision. Defer UNCHARGED with the exact retained envelope (when
     // S2 acquired one); the next Diary step re-decides through S2 itself (zero fetches on resubmit). A pure
     // definite source refusal is the only adapter refusal charged in this switch.
     if(out.pendingPair)persistEnvelope(out.pendingPair,out.pendingEvidence,out.source);
     else record(item,'deferred');
     return;
    }
    case 'wait':{
     if(out.pendingPair)persistEnvelope(out.pendingPair,out.pendingEvidence,out.source);
     else defer(item,prior);
     outcomes.set(lid,{checked:checked.has(lid),class:'not_now',reason:'in_flight',retryAt:out.dueAt??null,attempts:Number(stored.films[lid]?.attempts)||0,streak:Number(stored.films[lid]?.streak)||0,terminal:false});return;
    }
    case 'source_unavailable':{
     const detail=plainObj(out.detail)?out.detail:{};
     if(detail.outcome==='source_changed'){record(item,'source_changed');return;}
     if(detail.outcome==='refused'){record(item,detail.reason||'policy_refused');return;}
     // the adapter's typed retry class is consumed as-is: transport/not_now operational answers are never
     // reclassified as charged definite outcomes by this writer
     const forceClass=detail.retry==='transport'?'transport':detail.retry==='not_now'?'not_now':null;
     record(item,detail.reason||out.reason||'check_failed',{until:detail.until??out.until??null,...(forceClass?{forceClass}:{})});return;
    }
    case 'refused':{
     // an invalid retained envelope is discarded as an explicit stale-proof decision (uncharged, cleared);
     // a mutable ledger refusal (not_proved / evidence_not_in_force / evidence_ledger_absent) and any typed
     // retry:'not_now' operational refusal defer UNCHARGED with the exact envelope retained (returned pair
     // when S2 handed one back, else the prior tag unchanged); a pure definite source refusal charges once
     if(out.reason==='pending_pair_mismatch'||out.reason==='pending_pair_incomplete'){record(item,'deferred');return;}
     if(out.retry==='not_now'){
      // ADR 0252 (review round 6): an UNCLASSIFIED refusal reason (the unified Watchlist handoff marks it) is kept as the entry's reason and waits the fixed last-tier delay; it is never charged and never terminal.
      const kept=out.unclassified===true&&typeof out.reason==='string'?out.reason:'deferred';
      if(out.pendingPair)persistEnvelope(out.pendingPair,out.pendingEvidence,out.source,kept);
      else if(tagged)persistEnvelope(tagged.pair,tagged.evidence,tagged.source,kept);
      else record(item,kept);
      return;
     }
     if(out.pendingPair&&(out.reason==='not_proved'||out.reason==='evidence_not_in_force'||out.reason==='evidence_ledger_absent')){persistEnvelope(out.pendingPair,out.pendingEvidence,out.source);return;}
     if(out.reason==='evidence_ledger_absent'){record(item,'deferred');return;}
     record(item,'admission_failed');return;
    }
    case 'held':case 'redirect':{
     if(out.pendingPair)persistEnvelope(out.pendingPair,out.pendingEvidence,out.source);
     else if(tagged)persistEnvelope(tagged.pair,tagged.evidence,tagged.source);
     else record(item,'admission_held');
     return;
    }
    default:{
     if(out.pendingPair)persistEnvelope(out.pendingPair,out.pendingEvidence,out.source);
     else if(tagged)persistEnvelope(tagged.pair,tagged.evidence,tagged.source);
     else record(item,'deferred');
     return;
    }
   }
  };
  const resolveAtD1Watchlist=async(item,prior)=>{
   const lid=item.lid,intended=intentOf(prior),slug=item.slug||prior?.slug||null;
   const tagged=plainObj(prior?.admissionEnvelope)&&prior.admissionEnvelope.v===1?prior.admissionEnvelope:null;
   // the item's own occurrence fields, compared verbatim against a retained envelope's source: a missing
   // or changed occurrence is a mismatch the adapter refuses, never masked by the stored source. Callers
   // that did not offer the current occurrence/token never reach this branch (the loop defers them).
   // `queuedAt` here is the SOURCE occurrence time the caller offered (`sourceQueuedAt`), never the
   // mutable scheduling queue position the shared norm defaults/backlog-overwrites below.
   const source={lid:typeof lid==='string'?lid:null,slug:typeof slug==='string'?slug:null,firstSeenSnapshotId:item.firstSeenSnapshotId??null,firstSeenVersion:item.firstSeenVersion??null,queuedAt:item.sourceQueuedAt??null};
   if(tagged&&tagged.route!=='watchlist_admission'){
    // Another route's retained envelope: deferred UNCHANGED here — this shared due document is also serviced by
    // the Diary caller, which must never lose it to a Watchlist fresh check or a recording over it.
    record(item,'deferred',{admissionEnvelope:tagged});
    outcomes.set(lid,{checked:false,class:'not_now',reason:'in_flight',retryAt:null,attempts:Number(prior?.attempts)||0,streak:Number(prior?.streak)||0,terminal:false});
    return;
   }
   const envU=late()?null:await effectEnv(lid);
   if(source.firstSeenSnapshotId==null||source.firstSeenVersion==null||source.queuedAt==null||!Array.isArray(item.guard)){
    // The current ledger occurrence or row guard/token is unavailable on this offer (fresh AND replay): defer
    // UNCHANGED before any admission effect — an exact tagged proof stays retained, never replayed beside a
    // missing token and never masked with the stored source. An explicitly CHANGED occurrence still reaches
    // the adapter and mismatches there.
    if(tagged)record(item,'deferred',{admissionEnvelope:tagged});else defer(item,prior);
    outcomes.set(lid,{checked:false,class:'not_now',reason:'in_flight',retryAt:null,attempts:Number(prior?.attempts)||0,streak:Number(prior?.streak)||0,terminal:false,...(tagged?{envelopePending:true}:{})});
    return;
   }
   if(!envU){defer(item,prior);return;}
   // the ACTUAL returned envelope, tagged verbatim — never reconstructed from mutable entry fields
   const persistEnvelope=(pair,evidence,src,reason='deferred')=>record(item,reason,{admissionEnvelope:{v:1,route:'watchlist_admission',pair,evidence,source:src??null}});
   const linkSettled=async(tmdb,src)=>{
    await settleUnifiedLidClaim(item,tmdb,src);
   };
   const watchlistCheck=async()=>{
    if(stopped||fetched>=STEP_LIMIT||STEP_BUDGET_MS>remaining())return {fetched:{stop:'deferred'}};
    const fetchedPage=await watchlistTransport.follow({lid});
    if(!plainObj(fetchedPage)||typeof fetchedPage.html!=='string'||!fetchedPage.landing)return {fetched:fetchedPage};
    let tmdb=null,scheme='tmdb';
    try{
     const landing=fetchedPage.landing instanceof URL?fetchedPage.landing:new URL(String(fetchedPage.landing));
     const evidence=LetterboxdIdentity.pageEvidence(fetchedPage.html,landing,letterboxdPageTools());
     const observed=LetterboxdRatedAdmission.pageTmdbObservation({html:fetchedPage.html,landing},evidence);
     if(observed.state==='page_tv'||observed.state==='page_movie'){tmdb=String(observed.tmdbId);scheme=observed.state==='page_tv'?'tmdb_tv':'tmdb';}
    }catch{tmdb=null;}
    if(!tmdb)return {fetched:fetchedPage};
    const detail=scheme==='tmdb_tv'?await watchlistTransport.tvDetail({tmdb}):await watchlistTransport.movieDetail({tmdb});
    return {fetched:fetchedPage,detail,observedAt:iso(clock())};
   };
   const settlementOf=result=>plainObj(result?.settlement)?result.settlement:null;
   const unclassifiedSettled=result=>settlementOf(result)?.unclassified===true&&settlementOf(result)?.retry==='not_now';
   // An unclassified typed result: the adapter's own reason is kept (never reclassified by string), the retained envelope (the returned pair, else the tagged one) rides along, nothing is charged, the delay is fixed.
   const keepUnclassified=result=>{
    const reason=String(settlementOf(result)?.reason||result.reason||'deferred');
    const envelope=result.pendingPair?{v:1,route:'watchlist_admission',pair:result.pendingPair,evidence:result.pendingEvidence,source:result.source??null}:(tagged||null);
    record(item,reason,{forceClass:'not_now',unclassified:true,...(envelope?{admissionEnvelope:envelope}:{})});
   };
   let out;
   try{
    if(tagged){
     // retained-pair recovery: resubmitted through S2's pair-known entry before any source request
     out=await WatchlistAdmissionUnified.admitWatchlistItem(envU,{...item,slug,queuedAt:item.sourceQueuedAt??null},{fenceOldWriter:async()=>true,tools:letterboxdPageTools(),check:watchlistCheck,envelope:tagged,...(intended?{intendedTmdb:intended}:{})});
    }else{
     if(stopped||WRITE_RESERVE_MS>remaining()){defer(item,prior);return;}
     out=await WatchlistAdmissionUnified.admitWatchlistItem(envU,{...item,slug,queuedAt:item.sourceQueuedAt??null},{fenceOldWriter:async()=>true,tools:letterboxdPageTools(),check:watchlistCheck,...(intended?{intendedTmdb:intended}:{})});
    }
   }catch(error){
    if(error&&error.pendingPair)persistEnvelope(error.pendingPair,error.pendingEvidence,error.source);
    else record(item,error?.code==='admission_identity_held'||error?.reason?'admission_held':ADMISSION_NOT_NOW[error?.code]||'deferred',{...(tagged?{admissionEnvelope:tagged}:{})});
    // a systemic failure (moved/closed marker, lost fence, unavailable database) stops NEW source checks in
    // this step, exactly as a transport stop does — it is not a per-item outcome to charge and move past
    if(SYSTEMIC_CODES.has(String(error?.code)))stopped=true;
    return;
   }
   if(out.stop||out.detail?.stop||out.settlement?.stop)stopped=true;
   switch(out.outcome){
    case 'admitted':case 'attached':case 'present':{
     // the actual verified TMDB: the committed pair, the retained proof, or the CURRENT canonical owner read
     // back through the bridge — never the durable intent or the Personal links index as proof (a
     // present-from-D1 outcome may carry only the owner id, for a pair this step never checked)
     let tmdb=String(out.tmdb||out.pair?.tmdb||out.pendingPair?.tmdb||'');
     let tvSeen=out.pair?.scheme==='tmdb_tv'||out.pendingPair?.scheme==='tmdb_tv'||out.scheme==='tmdb_tv'||out.settlement?.scheme==='tmdb_tv';
     if(!TMDB.test(tmdb)){
      const bridge=await CanonicalCatalogReader.catalogFilmIdentityBridge(env,lid).catch(()=>null);
      if(bridge?.state==='ok'&&(!out.id||!bridge.filmId||bridge.filmId===out.id)){
       if(bridge.tmdb)tmdb=String(bridge.tmdb);
       else if(bridge.tmdbTv){tmdb=String(bridge.tmdbTv);tvSeen=true;}
      }
     }
     if(!TMDB.test(tmdb)){record(item,'deferred',{...(tagged?{admissionEnvelope:tagged}:{})});return;}
     if(intended!==null&&tmdb!==intended){record(item,'source_changed');return;}
     // the durable verified intent is persisted before the first non-atomic effect of this path (the link);
     // the admission itself is S2's one atomic batch, so no intent window precedes it
     await linkSettled(tmdb,tvSeen?{...out,scheme:'tmdb_tv',pair:{...(out.pair||{}),scheme:'tmdb_tv'}}:out);return;
    }
    case 'conflict':{
     // A conflict is a mutable canonical decision, never a success and never a stale charge: the catalog
     // bridge reads claims only (no admission row, eligible evidence, ledger veto or retirement), so it can
     // neither prove success nor bound this decision (a veto or an opposing claim can move while a trusted
     // LID claim remains). Defer UNCHARGED with the exact retained envelope (when S2 acquired one); the next
     // ledger-offered step re-decides through S2 itself (zero fetches on resubmit). No charge is manufactured
     // by re-entering S2 or by a bridge-read guard, and a pure definite source refusal is the only adapter
     // refusal charged in this switch.
     if(unclassifiedSettled(out)){keepUnclassified(out);return;}
     if(out.pendingPair)persistEnvelope(out.pendingPair,out.pendingEvidence,out.source);
     else if(tagged)record(item,'deferred',{admissionEnvelope:tagged});
     else record(item,'deferred');
     return;
    }
    case 'wait':{
     if(out.pendingPair)persistEnvelope(out.pendingPair,out.pendingEvidence,out.source);
     else if(tagged)record(item,'deferred',{admissionEnvelope:tagged});
     else defer(item,prior);
     outcomes.set(lid,{checked:checked.has(lid),class:'not_now',reason:'in_flight',retryAt:out.dueAt??null,attempts:Number(stored.films[lid]?.attempts)||0,streak:Number(stored.films[lid]?.streak)||0,terminal:false,...(out.pendingPair||tagged?{envelopePending:true}:{})});return;
    }
    case 'source_unavailable':{
     const detail=plainObj(out.detail)?out.detail:{};
     if(out.reason==='deferred'){defer(item,prior);return;}
     if(detail.outcome==='source_changed'){record(item,'source_changed');return;}
     // the adapter's typed unclassified result (reason, envelope, fixed delay) is consumed before any string-based branch, the refusal-policy branch included
     if(unclassifiedSettled(out)||detail.unclassified===true){keepUnclassified(out);return;}
     if(detail.outcome==='refused'){record(item,detail.reason||'policy_refused');return;}
     // the adapter's typed retry class is consumed as-is: transport/not_now operational answers are never
     // reclassified as charged definite outcomes by this writer, and a transport answer (including the
     // adapter's caught `check_failed`) ends the pass — no later item is checked
     if(detail.retry==='transport')stopped=true;
     if(out.pendingPair){persistEnvelope(out.pendingPair,out.pendingEvidence,out.source);return;}
     const forceClass=detail.retry==='transport'?'transport':detail.retry==='not_now'?'not_now':null;
     record(item,detail.reason||out.reason||'check_failed',{until:detail.until??out.until??null,...(forceClass?{forceClass}:{}),...(forceClass&&tagged?{admissionEnvelope:tagged}:{})});return;
    }
    case 'refused':{
     // an invalid retained envelope is discarded as an explicit stale-proof decision (uncharged, cleared);
     // a mutable ledger refusal (not_proved / evidence_not_in_force / evidence_ledger_absent) defers
     // UNCHARGED with the exact envelope retained when one exists — with or without a new pair, the tagged
     // proof is never dropped by a no-pair refusal; a pure definite source refusal charges once as before
     if(out.reason==='pending_pair_mismatch'||out.reason==='pending_pair_incomplete'){record(item,'deferred');return;}
     // ADR 0252 (review round 7): the adapter's typed settlement is consumed as returned, never re-derived from the reason string. An UNCLASSIFIED refusal keeps its reason and the retained envelope, charges nothing and waits
     // the fixed last-tier delay; a known operational (uncharged) refusal is re-read at once with the envelope retained; a typed transport answer stops the pass; only a typed business (definite) refusal charges.
     if(unclassifiedSettled(out)){keepUnclassified(out);return;}
     if(settlementOf(out)?.retry==='not_now'){
      if(out.pendingPair)persistEnvelope(out.pendingPair,out.pendingEvidence,out.source);
      else if(tagged)record(item,'deferred',{admissionEnvelope:tagged});
      else record(item,'deferred');
      return;
     }
     if(settlementOf(out)?.retry==='transport'){stopped=true;record(item,out.reason||'check_failed',{forceClass:'transport',until:out.until??settlementOf(out).until??null,...(tagged?{admissionEnvelope:tagged}:{})});return;}
     if(['not_proved','evidence_not_in_force','evidence_ledger_absent'].includes(out.reason)){
      if(out.pendingPair)persistEnvelope(out.pendingPair,out.pendingEvidence,out.source);
      else if(tagged)record(item,'deferred',{admissionEnvelope:tagged});
      else record(item,'deferred');
      return;
     }
     record(item,'admission_failed');return;
    }
    case 'held':case 'redirect':{
     if(out.pendingPair)persistEnvelope(out.pendingPair,out.pendingEvidence,out.source);
     else if(tagged)record(item,'deferred',{admissionEnvelope:tagged});
     else record(item,'admission_held');
     return;
    }
    default:{
     if(out.pendingPair)persistEnvelope(out.pendingPair,out.pendingEvidence,out.source);
     else if(tagged)record(item,'deferred',{admissionEnvelope:tagged});
     else record(item,'deferred');
     return;
    }
   }
  };
  const resolveAtD1=async(item,prior)=>{
   const lid=item.lid,intended=intentOf(prior),lidIntent=lidIntentOf(prior);
   if(route==='watchlist_admission'&&watchlistTransport&&!lidIntent&&!prior?.pendingEvidence){await resolveAtD1Watchlist(item,prior);return;}
   if(route==='ratings_diary'&&diaryTransport&&!lidIntent&&!prior?.pendingEvidence){await resolveAtD1Unified(item,prior);return;}
   // A Diary-owned tagged envelope is deferred UNCHANGED here: this shared due document is also serviced by the
   // Watchlist caller, which must never route the retained pair into a legacy fresh acquisition or drop it by
   // recording over it. The Diary caller consumes it on its own next step (or local settlement above proves it).
   if(plainObj(prior?.admissionEnvelope)&&prior.admissionEnvelope.v===1){
    record(item,'deferred',{admissionEnvelope:prior.admissionEnvelope});
    outcomes.set(lid,{checked:false,class:'not_now',reason:'in_flight',retryAt:null,attempts:Number(prior?.attempts)||0,streak:Number(prior?.streak)||0,terminal:false});
    return;
   }
   let verdict=null,checkedDigest=null,checkedRoot=null,lidProof=null;
   // AIR-673: a persisted LID-only intent is recovered through the SAME coordinator before any source request: a lost response (the admission applied, the entry survived) settles from the intent's own applied receipt with
   // no fetch; a live attempt waits (the entry, the intent, is kept); anything else falls through to the ordinary check, whose result is compared to the intent before it changes anything.
   if(lidIntent&&!intended){
    if(late()||!guarded(lid)){defer(item,prior);return;}
    const recovered=await LetterboxdAdmissionD1.admitVerifiedLidOnly(await effectEnv(lid),{lid,route,settleOnly:true,intent:{proofDigest:lidIntent},now:()=>iso(clock())}).catch(error=>({outcome:'deferred',reason:error&&error.code||'admission_unavailable'}));
    if(recovered.outcome==='present_lid_only'&&recovered.ownReplay===true&&typeof recovered.id==='string'){
     counts.verified++;settled.set(lid,'lid_only');clear.push(lid);
     lidOwned.set(lid,{filmId:recovered.id,proofDigest:lidIntent,requestId:recovered.requestId||null,replay:true});
     labels.set(lid,{title:null,year:null,tmdb:null,lidOnly:true});
     return;
    }
    if(recovered.outcome==='wait'){defer(item,prior);return;}
   }
   const reacquire=async()=>{
    if(stopped||STEP_LIMIT<=fetched||STEP_BUDGET_MS>remaining())return {ok:false,reason:'deferred'};
    fetched++;counts.checked++;checked.add(lid);
    let outcome;
    try{outcome=await checkOne(env,item,{clock,fetchImpl,remaining,lidOnlyRules});}catch(error){outcome={state:'pending',reason:'check_failed'};}
    if(outcome.stop){stopped=true;}
    // The page proved a lid-only Film (H1): this TMDB coordinator call ends here, uncharged and with nothing reserved; the `lid_only` kind of the same common key takes over below.
    if(outcome.state==='lid_only'){
     // Mismatch in either direction is a changed source, never an overwrite of the durable intent: a TMDB intent meeting a lid-only page, or a LID-only intent of ANOTHER proof digest.
     if(intended!==null||(lidIntent&&lidIntent!==outcome.proof.proof.proofDigest))return {ok:false,reason:'source_changed',charged:true};
     lidProof=outcome.proof;return {ok:false,reason:'lid_only_page',charged:false};
    }
    if(outcome.state==='verified'&&lidIntent)return {ok:false,reason:'source_changed',charged:true};
    if(outcome.state!=='verified'){const kind=classify(outcome.reason);return {ok:false,reason:outcome.reason,charged:kind==='gone'||kind==='definite'};}
    verdict=outcome.verdict;checkedDigest=outcome.pageDigest||null;checkedRoot=outcome.commonRoot||null;
    if(WRITE_RESERVE_MS>remaining())return {ok:false,reason:'deferred'};
    // The durable intent is written before the first effect, but never over a DIFFERENT one: the coordinator answers `source_changed` for that.
    if(intended===null||intended===String(verdict.tmdb)){if(!(await intend(item,verdict.tmdb)))return {ok:false,reason:'deferred'};}
    const evidenceSha256=await pageCheckDigest(item,verdict);
    return {ok:true,receipt:{tmdb:verdict.tmdb,archiveSha256:evidenceSha256,title:verdict.title,year:verdict.year,filmPath:verdict.filmPath},
     evidence:{subject:{kind:'letterboxd_lid',value:lid},relation:'same_work',object:{kind:'tmdb_movie',value:verdict.tmdb},polarity:'asserts',route,method:'page_check',sourceRoot:outcome.commonRoot||evidenceSha256,sourceRef:'diary:'+lid+':legacy:'+evidenceSha256,...(outcome.commonRoot?{legacySourceRoot:evidenceSha256,legacyAlternates:[{route:'ratings_diary',sourceRoot:evidenceSha256},{route:'watchlist_admission',sourceRoot:evidenceSha256}]}:{}),observedAt:iso(clock())}};
   };
   const finalize=async(result,guard)=>{
    record(item,result.outcome==='source_unavailable'?String(result.reason||'check_failed'):D1_TERMINAL[result.outcome]||'admission_failed');
    try{
     const out=await LetterboxdFacts.updateDiaryIdentity(env,{set:{[lid]:set[lid]},expect:expectOf([lid]),extra:[...guardsOf([lid]),guard.statement]});
     if(out?.conflicts?.includes(lid)||out?.refused?.includes(lid)){delete set[lid];counts.pending--;return {refused:true};}
    }catch(error){
     // Nothing of this terminal write landed: the computed entry is dropped, so a failed write leaves the entry (and its intent) as it was read.
     delete set[lid];counts.pending--;
     if(error&&error.code==='write_contention')return {refused:true};
     throw error;
    }
    stored.films[lid]=set[lid];base.set(lid,JSON.stringify(set[lid]));delete set[lid];
    fences.set(lid,guard.statement);
    return {wrote:true};
   };
   let out;
   try{
    const effectHeld=late()?null:await effectEnv(lid);
    if(!effectHeld){defer(item,prior);return;}
    out=await LetterboxdAdmissionD1.admitVerifiedFilm(effectHeld,{kind:'lid',lid,intent:intended?{tmdb:intended}:null,evidenceDue:intended!==null&&dueOf(prior),pendingEvidence:prior?.pendingEvidence||null,reacquire,finalize,now:()=>iso(clock())});
   }catch(error){record(item,error?.code==='admission_identity_held'||error?.reason?'admission_held':ADMISSION_NOT_NOW[error?.code]||'deferred');return;}
   const tmdb=verdict?String(verdict.tmdb):intended;
   switch(out.outcome){
    case 'admitted':case 'present':{
     if(!tmdb){record(item,'deferred');return;}
     const linked=await LetterboxdFacts.bridgeDiaryFilm(await effectEnv(lid),{lid,tmdb}).catch(()=>({state:'error'}));
     if(linked.state==='linked'){counts.verified++;settled.set(lid,'verified');handoff(lid,tmdb,verdict?(out.evidenceRoot||checkedRoot||checkedDigest):null);labels.set(lid,verdict?label(verdict):{title:null,year:null,tmdb});return;}
     record(item,linked.state==='conflict'?'link_conflict':'link_failed',linked.state==='conflict'?{}:{tmdb});
     return;
    }
    // AIR-673 / ADR 0217 decision 9: the lid is a lid-only Film (admitted by the coordinator's `lid_only` kind, or found already admitted). The entry stays on the existing `lb-<lid>` fact key with NO invented `tmdb:` alias:
    // nothing is bridged or linked, the `linking` intent is cleared with the outcome `lid_only`, and the caller's label carries `lidOnly` with no TMDB movie. The coordinator's `present_lid_only` settles only; no receipt is written here.
    case 'admitted_lid_only':case 'present_lid_only':{
     // Settled by the coordinator for this lid: the Film is a lid-only Film (present from another route, or the TMDB page met it: never an automatic attach). The success is only as good as the CURRENT ownership,
     // so the same assertion rides in the Diary write below and is evaluated again before the label is trusted (`lidOwned`).
     if(typeof out.id!=='string'){record(item,'deferred');return;}
     counts.verified++;settled.set(lid,'lid_only');clear.push(lid);lidOwned.set(lid,{filmId:out.id,proofDigest:null,requestId:null,replay:false});labels.set(lid,{title:null,year:null,tmdb:null,lidOnly:true});return;
    }
    case 'other_code':case 'conflict':case 'source_changed':return;
    case 'wait':defer(item,prior);outcomes.set(lid,{checked:false,class:'not_now',reason:'in_flight',retryAt:out.dueAt??null,attempts:Number(stored.films[lid]?.attempts)||0,streak:Number(stored.films[lid]?.streak)||0,terminal:false});return;
    case 'source_unavailable':
     if(out.reason==='lid_only_page'&&lidProof){await settleLidOnlyPage(item,prior,lidProof,finalize);return;}
     if(out.reason==='deferred'){defer(item,prior);return;}if(out.charged&&out.finalized)return;record(item,out.reason||'check_failed');return;
    case 'held':case 'redirect':record(item,'admission_held');return;
    default:
     // The pair is admitted but the evidence of THIS check is not proven recorded: the repair intent stays, with the evidence to record, so the next step records it WITHOUT a fetch and only then links.
     if(out.reason==='evidence_unrecorded'&&tmdb){
      const cur=stored.films[lid]||prior||{};
      set[lid]={reason:'linking',class:'intent',slug:item.slug||cur.slug||null,tmdb,attempts:Number(cur.attempts)||0,streak:Number(cur.streak)||0,queuedAt:queuePos(cur)||item.queuedAt||iso(now),lastAttemptAt:iso(now),nextAttemptAt:iso(now),route,evidenceDue:true,pendingEvidence:out.pendingEvidence};
      counts.pending++;
      outcomes.set(lid,{checked:checked.has(lid),class:'not_now',reason:'evidence_unrecorded',retryAt:null,attempts:Number(cur.attempts)||0,streak:Number(cur.streak)||0,terminal:false});
      return;
     }
     record(item,'deferred');
   }
  };
  for(const item of wanted){
   const lid=item.lid,own=links.get(lid)||{};
   const prior=stored.films[lid]||null,attempts=Number(prior?.attempts)||0;
   // The film slug of the same Diary row is kept on the shared entry: a caller that has none (a pruned first-seen snapshot) never turns it into `slug_missing`.
   if(!item.slug&&typeof prior?.slug==='string'&&SLUG.test(prior.slug))item.slug=prior.slug;
   // Another step holds this id's check reservation: it is neither checked nor written by this one (an expired reservation, left by a crashed step, is free).
   if(reservedActive(prior)&&!mine.has(lid)){counts.deferred++;outcomes.set(lid,{checked:false,class:'not_now',reason:'in_flight',retryAt:prior.reservation.until,attempts:attempts,streak:Number(prior.streak)||0,terminal:false,envelopePending:true});unknownIds.add(lid);continue;}
   // A Diary-owned tagged envelope is owed S2 proof, not a Personal link: an existing link (possibly inferred)
   // settles nothing here. The owning Diary caller replays it through S2 below; any other caller defers it
   // unchanged (no legacy fresh acquisition, no drop by recording over it).
   if(plainObj(prior?.admissionEnvelope)&&prior.admissionEnvelope.v===1&&route!==(prior.admissionEnvelope.route||'ratings_diary')){
    record(item,'deferred',{admissionEnvelope:prior.admissionEnvelope});
    outcomes.set(lid,{checked:false,class:'not_now',reason:'in_flight',retryAt:null,attempts:Number(prior?.attempts)||0,streak:Number(prior?.streak)||0,terminal:false,envelopePending:true});
    continue;
   }
   // ALL internally created Watchlist items (due/backlog, not on the caller's page) defer unchanged:
   // the due ledger offer is the only intake authority — no fresh admission and no tagged replay runs
   // beside the current ledger token, whatever the stored entry holds. A caller-offered item carrying
   // the current occurrence/token is the offer by definition.
   if(route==='watchlist_admission'&&item.onPage===false){defer(item,prior);continue;}
   // An OWNED Watchlist tagged obligation is consumed ahead of every already-linked/link-repair/backoff
   // shortcut: those paths can clear or record over the entry without the retained proof being resubmitted.
   if(route==='watchlist_admission'&&admissionAtD1&&plainObj(prior?.admissionEnvelope)&&prior.admissionEnvelope.v===1&&prior.admissionEnvelope.route==='watchlist_admission'){
    if(!(await take(item,stored.films[lid]||null)))continue;
    await resolveAtD1(item,prior);continue;
   }
   // Already linked: nothing to check. A pending entry on a linked id is a bridge that failed after the alias and the record link were committed (review of PR #720):
   // the committed projection is repaired (no outbound request, no admission, no new fact) and the entry is cleared only when that succeeded.
   // A tagged envelope entry is excluded: it owes the adapter's own S2 replay (below), not this shortcut.
   // After the Stage A flip an entry that still owes the evidence of its check is excluded too: the coordinator records it first.
   if(own.tmdb&&!(plainObj(prior?.admissionEnvelope)&&prior.admissionEnvelope.v===1)&&!(own.claimed&&prior?.pendingEvidence)){
    settled.set(lid,'linked');
    // After the Stage A flip one Film already holds both claims: there is no projection to repair and nothing left to claim, so the entry is done (AIR-1004).
    if(own.claimed){if(prior)counts.repaired++;clear.push(lid);continue;}
    // ADR 0184, AIR-559: a link that this step did NOT verify itself is never offered: the link index alone does not say how the pair was made (an inferred title/year import before AIR-559 left some
    // pairs unmarked). Only a `claim_pending` entry is served here, and only one this step created from its own verified bridge, an existing trusted bridge or a confirmed `link_failed` repair, for the
    // same movie the link still names; it obeys its backoff and its attempt bound whether the id is on Diary page 1 or not.
    if(TMDB.test(String(own.tmdb))&&prior&&prior.reason===CLAIM_REASON&&claimDue(prior)&&String(prior.tmdb)===String(own.tmdb))claimPairs.push({lid,tmdb:String(own.tmdb)});
    if(!prior){clear.push(lid);continue;}
    if(prior.reason===CLAIM_REASON)continue; // served by the claim step below, not a link repair
    // A link intent of THIS step for the same movie (`linking` after a verified page or trusted bridge, `link_failed` after a confirmed admission) whose alias and
    // record committed before the step was cut off: the repaired pair is handed off to the claim like a fresh bridge. Any other prior reason, or another movie,
    // is cleared as before and never offered (the link was not proved by this step).
    const ownIntent=LINK_REASONS.has(prior.reason)&&TMDB.test(String(prior.tmdb||''))&&String(prior.tmdb)===String(own.tmdb);
    try{const repaired=await LetterboxdFacts.reprojectDiaryFilm(env,lid);if(repaired.state==='projected'){counts.repaired++;if(ownIntent)handoff(lid,own.tmdb);else clear.push(lid);}else{counts.skipped++;}}catch{counts.skipped++;}
    continue;
   }
   if(prior&&prior.reason===CLAIM_REASON){clear.push(lid);continue;} // the Ratings link is gone: nothing to claim
   if(prior&&prior.reason==='owner_dismissed'){settled.set(lid,'owner_dismissed');continue;} // settled by the owner: never checked again
   // AIR-905 / ADR 0246 G5: Watchlist LID-first (S5a) must not wait for a Personal factKey that
   // `scan_facts` used to create. Diary still skips when the Personal record is missing.
   if(!own.factKey&&route!=='watchlist_admission'){counts.skipped++;outcomes.set(lid,{checked:false,class:'not_now',reason:'unavailable',retryAt:null,attempts:prior?attempts:null,streak:Number(prior?.streak)||0,terminal:false});continue;}
   // A bridge whose admission was confirmed but whose alias/record link did not commit (`link_failed` with its verified movie id) is completed locally:
   // no source request and no admission, whatever the source-attempt count. Only a confirmed admission ever writes this entry.
   if(prior&&prior.reason==='link_failed'&&TMDB.test(String(prior.tmdb||''))&&!(plainObj(prior?.admissionEnvelope)&&prior.admissionEnvelope.v===1)){
    if(late()){defer(item,prior);continue;}
    if(!(await take(item,prior)))continue;
    try{
     if(late()||!guarded(lid))throw Object.assign(new Error('late'),{code:'late'});
     const linked=await LetterboxdFacts.bridgeDiaryFilm(await effectEnv(lid),{lid,tmdb:String(prior.tmdb)});
     if(linked.state==='linked'){counts.repaired++;settled.set(lid,'linked');handoff(lid,prior.tmdb);}
     else record(item,'link_conflict');
    }catch{counts.skipped++;}
    continue;
   }
   // Not due (backoff): left as it is; the outcome is the stored entry (copied by the Watchlist ledger, never charged again).
   // ADR 0252 decision 6: the attempt cap ends nothing. The effective count (the entry's, the caller's row budget and the backlog record's, whichever is larger) is held on the entry so that every store agrees,
   // and an item at or past the former cap is checked like any other when it is due (its backoff is the last tier, repeating); `needs_owner_review` stays a visibility label.
   const eff=Math.max(attempts,item.seed||0);
   if(prior&&Date.parse(prior.nextAttemptAt)>now){
    if(eff>attempts&&!set[lid])set[lid]={...prior,attempts:eff};
    if(item.onPage&&item.slug&&prior.slug!==item.slug)set[lid]={...prior,...(set[lid]||{}),slug:item.slug};
    counts.deferred++;continue;
   }
   // An intent whose alias never committed is an ordinary source retry past the former cap: it stops being served as a repair.
   if(prior&&eff>=MAX_ATTEMPTS&&LINK_REASONS.has(prior.reason))set[lid]={...prior,...(set[lid]||{}),reason:'link_interrupted',class:'definite'};
   if(!place(item))continue;
   counts.considered++;
   // Better same-row evidence keeps the retry alive: a newly seen usable slug is saved on the existing pending entry first (attempts and backoff unchanged), whatever follows.
   if(prior&&item.onPage&&item.slug&&prior.slug!==item.slug)set[lid]={...prior,slug:item.slug};
   if(!open){defer(item,prior);continue;}
   // A Diary-owned tagged envelope is deferred UNCHANGED here for every other caller: this shared due
   // document is also serviced by the Watchlist step, which must never route the retained pair into a legacy
   // fresh acquisition or drop it by recording over it (the Diary caller consumes it on its own next step;
   // the linked-repair path above already settled the case where completion is actually proven).
   if(plainObj(prior?.admissionEnvelope)&&prior.admissionEnvelope.v===1&&route!==(prior.admissionEnvelope.route||'ratings_diary')){
    record(item,'deferred',{admissionEnvelope:prior.admissionEnvelope});
    outcomes.set(lid,{checked:false,class:'not_now',reason:'in_flight',retryAt:null,attempts:Number(prior?.attempts)||0,streak:Number(prior?.streak)||0,terminal:false,envelopePending:true});
    continue;
   }
   // 1. An existing trusted D1 bridge is consumed, never re-proved or re-registered.
   let bridge=null;
   try{bridge=await CanonicalCatalogReader.catalogFilmIdentityBridge(env,lid);}catch(error){if(['film_person_held','film_person_unavailable','film_person_generation_moved','canonical_read_unavailable','canonical_read_not_authoritative'].includes(error?.code)){defer(item,prior);continue;}bridge=null;}
   // At `d1` an unresolved intent (or an evidence obligation) of this id is settled by the coordinator, never replaced or bypassed by a bridge shortcut that performed no check.
   if(bridge?.state==='ok'&&bridge.tmdb&&!(admissionAtD1&&(intentOf(prior)!==null||lidIntentOf(prior)!==null||prior?.pendingEvidence||prior?.admissionEnvelope))){
    item.bridged=true;
    if(late()){defer(item,prior);continue;}
    if(!(await take(item,stored.films[lid]||null)))continue;
    if(!(await intend(item,bridge.tmdb))){release(item);counts.deferred++;continue;}
    try{
     if(late()||!guarded(lid))throw Object.assign(new Error('late'),{code:'late'});
     const linked=await LetterboxdFacts.bridgeDiaryFilm(await effectEnv(lid),{lid,tmdb:bridge.tmdb});
     if(linked.state==='linked'){counts.bridged++;settled.set(lid,'linked');handoff(lid,bridge.tmdb);const known=await CanonicalCatalogReader.catalogTitlesFromD1(env,[{id:'tmdb_'+bridge.tmdb,tmdbId:bridge.tmdb}],gate).catch(()=>({}));const title=known['tmdb_'+bridge.tmdb]?.title||null;labels.set(lid,{title,year:null,tmdb:bridge.tmdb});continue;}
     record(item,'link_conflict');continue;
    }catch{defer(item,prior);continue;}
   }
   if(bridge&&(bridge.state==='conflict'||bridge.state==='retired')&&!(plainObj(prior?.admissionEnvelope)&&prior.admissionEnvelope.v===1&&route===(prior.admissionEnvelope.route||'ratings_diary'))){record(item,'bridge_'+bridge.state);continue;}
   // 2. A bounded source check, only for an id that is due and only while the lease leaves room.
   if(!item.slug){record(item,'slug_missing');continue;}
   if(stopped||fetched>=STEP_LIMIT||remaining()<STEP_BUDGET_MS){defer(item,prior);continue;}
   // Exclusive ownership of this check before any request (see RESERVATION_MS): at most one real check per reservation, whatever else runs.
   if(!(await take(item,stored.films[lid]||null)))continue;
   if(admissionAtD1){await resolveAtD1(item,prior);continue;}
   fetched++;counts.checked++;checked.add(lid);
   let outcome;
   try{outcome=await checkOne(env,item,{clock,fetchImpl,remaining});}catch(error){outcome={state:'pending',reason:'check_failed'};}
   if(outcome.stop)stopped=true;
   if(outcome.state==='verified'){
    let confirmed=false;
    try{
     if(remaining()<WRITE_RESERVE_MS)throw Object.assign(new Error('budget'),{code:'budget'});
     if(!(await intend(item,outcome.verdict.tmdb)))throw Object.assign(new Error('intent_unwritten'),{code:'intent_unwritten'});
     {
     const admitted=await writeReceipt(await effectEnv(lid)||(()=>{throw Object.assign(new Error('late'),{code:'late'});})(),item,outcome.verdict,clock,outcome.pageDigest);
     if(admitted==='conflict'||admitted==='other_code')throw Object.assign(new Error('admission_conflict'),{code:'admission_conflict'});
     const receiptKey='tmdb_'+outcome.verdict.tmdb,{value:receipts}=await LetterboxdFacts.readAdmissionReceipts(env);
     const receipt=receipts?.films?.[receiptKey];
     if(!receipt)throw new Error('receipt_missing');
     const admission=await CanonicalRatedAdmission.applyRatedAdmissionRetention(await effectEnv(lid),{event:'diary:'+lid,admissions:[{receiptKey,receipt}]});
     confirmed=admissionConfirmed(admission);
     if(!confirmed)outcome={state:'pending',reason:admission?.state==='skipped'?'admission_skipped':'admission_not_confirmed'};
     }
    }catch(error){outcome={state:'pending',reason:error?.code==='admission_identity_held'||error?.reason?'admission_held':ADMISSION_NOT_NOW[error?.code]||error?.code||(error?.message==='receipt_missing'?'receipt_missing':'admission_failed')};}
    if(confirmed){
     const linked=await LetterboxdFacts.bridgeDiaryFilm(await effectEnv(lid),{lid,tmdb:outcome.verdict.tmdb}).catch(()=>({state:'error'}));
     if(linked.state==='linked'){counts.verified++;settled.set(lid,'verified');handoff(lid,outcome.verdict.tmdb,outcome.commonRoot||outcome.pageDigest);labels.set(lid,label(outcome.verdict));continue;}
     outcome={state:'pending',reason:linked.state==='conflict'?'link_conflict':'link_failed',...(linked.state==='conflict'?{}:{tmdb:outcome.verdict.tmdb})};
    }
   }
   record(item,outcome.reason,{tmdb:outcome.tmdb||null,until:Number.isFinite(outcome.until)?outcome.until:null});
  }
  let persisted=true,refused=[],conflicted=[];
  // A real check that reached the source and got an answer (gone, definite or settled; not a transport stop) is the Monitor's proof of progress.
  const answered=[...checked].some(lid=>settled.has(lid)||(set[lid]&&['gone','definite'].includes(storedClass(set[lid])||classify(set[lid].reason))));
  // The backlog ids that now have an entry (this step's, or one that already existed) leave it in the same write, bound to the record this step read.
  for(const item of wanted)if(Object.hasOwn(baseB,item.lid)&&!backlogAdd[item.lid]&&(set[item.lid]||settled.has(item.lid)||stored.films[item.lid]))backlogRemove.push(item.lid);
  {
   const removeNow=[...new Set(backlogRemove)].filter(lid=>Object.hasOwn(baseB,lid));
   const hints=Object.fromEntries(wanted.map(item=>[item.lid,{slug:item.slug||null,queuedAt:item.queuedAt||iso(now),attempts:item.seed||0}]));
   const clearNow=clear.filter(lid=>stored.films[lid]);
   // AIR-599 (fourth review of PR #1009): EVERY materialization of a ledger row's seed carries that row's token guard in its batch: the entry (`set`), the backlog record of a refused id (`backlogAdd`, `hints`), and the
   // expected absence of an entry for an id that only the backlog receives. One batch for all ids; if it is refused (a moved document or a moved token), each id is written alone with its own guard, so one stale id never
   // rolls back another id's answered check (its charge) and only the stale id is `entry_changed`.
   // AIR-673: the current-ownership assertion of every lid-only success rides in the SAME D1 batch as its entry write (a competing claim, a moved proof row or a missing own receipt refuses the write).
   for(const [lid,owned] of [...lidOwned]){try{ownerStatements.set(lid,await LetterboxdAdmissionD1.lidOnlySettlementGuard({lid,...owned}));}catch{ownershipLost.add(lid);}}
   const idsOf=[...new Set([...Object.keys(set),...clearNow,...removeNow,...Object.keys(backlogAdd)])];
   for(const lid of idsOf)attemptedIds.add(lid);
   const pick=(map,lids)=>Object.fromEntries(lids.filter(lid=>Object.hasOwn(map,lid)).map(lid=>[lid,map[lid]]));
   const writeFor=lids=>{
    const inSet=pick(set,lids),inAdd=pick(backlogAdd,lids),inRemove=removeNow.filter(lid=>lids.includes(lid)),inClear=clearNow.filter(lid=>lids.includes(lid));
    return LetterboxdFacts.updateDiaryIdentity(env,{set:inSet,clear:inClear,backlogAdd:inAdd,backlogRemove:inRemove,backlogOnRefuse:pick(hints,lids),expect:expectOf([...Object.keys(inSet),...inClear,...inRemove,...Object.keys(inAdd)]),expectBacklog:Object.fromEntries([...Object.keys(inAdd),...inRemove].map(lid=>[lid,baseB[lid]??null])),extra:[...guardsOf(lids),...lids.filter(lid=>ownerStatements.has(lid)&&!ownershipLost.has(lid)).map(lid=>ownerStatements.get(lid))],...(answered?{checkedAt:iso(now)}:{})});
   };
   const absorb=(out,lids)=>{
    // a per-id write that returned (not refused/conflicted) is a CONFIRMED commit of that id's staged set/clear
    for(const lid of lids)if(!(Array.isArray(out?.refused)&&out.refused.includes(lid))&&!(Array.isArray(out?.conflicts)&&out.conflicts.includes(lid)))committedIds.add(lid);
    for(const lid of Array.isArray(out?.refused)?out.refused:[])refused.push(lid);
    for(const lid of Array.isArray(out?.conflicts)?out.conflicts:[])conflicted.push(lid);
    counts.backlogFull+=Array.isArray(out?.full)?out.full.length:0;
   };
   try{
    absorb(await writeFor(idsOf),idsOf);
   }catch(error){
    if(error&&error.code==='write_contention'&&idsOf.length>1){
     // Isolate: each id on its own (the first batch wrote nothing).
     for(const lid of idsOf){
      try{absorb(await writeFor([lid]),[lid]);}
      catch(inner){if(inner&&inner.code==='write_contention')conflicted.push(lid);else{persisted=false;counts.persistFailed=1;break;}}
     }
    }else{
     // Contention: a moved document or a moved ledger row token. Nothing was written; the ids stay as they were (not now, no attempt).
     persisted=false;
     if(error&&error.code==='write_contention'){counts.entryChanged=(counts.entryChanged||0)+Math.max(1,Object.keys(set).length);}else counts.persistFailed=1;
    }
   }
   if(conflicted.length)counts.entryChanged=(counts.entryChanged||0)+conflicted.length;
  }
  // AIR-673: a lid-only success is trusted only while the CURRENT ownership holds. An id whose batch was refused or whose ownership no longer holds now is NOT settled: no label, an outcome that keeps it due.
  for(const [lid,owned] of lidOwned){
   let holds=!ownershipLost.has(lid)&&!refused.includes(lid)&&!conflicted.includes(lid)&&persisted;
   if(holds){try{holds=await LetterboxdAdmissionD1.lidOnlyOwnershipHolds(env,{lid,...owned});}catch{holds=false;}}
   if(!holds){ownershipLost.add(lid);settled.delete(lid);labels.delete(lid);}
  }
  for(const lid of refused)counts.capRefused++;
  // The explicit outcome of every id this step was asked about (and of the ids it serviced on its own).
  for(const item of wanted){
   const lid=item.lid;
   if(ownershipLost.has(lid)){outcomes.set(lid,{checked:checked.has(lid),class:'not_now',reason:'ownership_changed',retryAt:null,attempts:Number(stored.films[lid]?.attempts)||0,streak:Number(stored.films[lid]?.streak)||0,terminal:false});continue;}
   if(settled.has(lid)){outcomes.set(lid,{checked:checked.has(lid),class:'settled',reason:settled.get(lid),retryAt:null,attempts:Number(stored.films[lid]?.attempts)||0,streak:0,terminal:false});continue;}
   if(refused.includes(lid)){outcomes.set(lid,{checked:false,class:'not_now',reason:'diary_cap',retryAt:null,attempts:item.seed||0,streak:0,terminal:false});continue;}
   if(conflicted.includes(lid)){outcomes.set(lid,{checked:checked.has(lid),class:'not_now',reason:'entry_changed',retryAt:null,attempts:null,streak:null,terminal:false});continue;}
   if(outcomes.has(lid))continue;
   const prior=stored.films[lid]||null,entry=persisted&&set[lid]?set[lid]:prior;
   if(!persisted&&set[lid]){outcomes.set(lid,{checked:checked.has(lid),class:'not_now',reason:'persist_failed',retryAt:prior?.nextAttemptAt??null,attempts:prior?Number(prior.attempts)||0:null,streak:Number(prior?.streak)||0,terminal:false});continue;}
   if(!entry){outcomes.set(lid,{checked:false,class:'not_now',reason:'deferred',retryAt:null,attempts:null,streak:0,terminal:false});continue;}
   const n=Number(entry.attempts)||0,cls=LINK_REASONS.has(entry.reason)||entry.reason===CLAIM_REASON?'intent':(storedClass(entry)||classify(entry.reason));
   if(n>=MAX_ATTEMPTS&&cls!=='settled'&&checked.has(lid))counts.atCap++;
   const disposition=typedUnclassified.has(lid)&&(storedClass(entry)||'not_now')==='not_now'?'unclassified':dispositionOf(entry);
   if(checked.has(lid)){const key=cls==='not_now'||cls==='intent'?'notNow':cls;counts[key]=(counts[key]||0)+1;if(disposition==='unclassified')counts.unclassified=(counts.unclassified||0)+1;}
   outcomes.set(lid,{checked:checked.has(lid),class:cls,...(disposition==='unclassified'?{disposition}:{}),reason:entry.reason,retryAt:entry.nextAttemptAt??null,attempts:n,streak:Number(entry.streak)||0,terminal:false,needsOwnerReview:n>=MAX_ATTEMPTS&&cls!=='settled',...(entry.checkId&&checked.has(lid)?{checkId:entry.checkId}:{})});
  }
  // The history guard each terminal write of this step carried (a statement a caller's OWN batch can ride with): the Watchlist ledger settles its row with it, so a competing attempt that reserved or applied between
  // this write and that settlement refuses the settlement (the row stays as it was and is read again).
  for(const [lid,statement] of fences){const outcome=outcomes.get(lid);if(outcome)outcome.historyGuard=statement;}
  // AIR-673: the Watchlist ledger settles its row with the same ownership assertion in ITS batch.
  for(const [lid,statement] of ownerStatements){const outcome=outcomes.get(lid);if(outcome&&outcome.class==='settled')outcome.ownerGuard=statement;}
  // AIR-826: what the Watchlist route decided for every id that did NOT settle, as members of CLOSED vocabularies only (anything outside them is `other`; flags are boolean or null, the attempt count a bounded integer).
  // No id, slug, proof, token or free text can reach the line. Bounded to five lines a step; best effort, no outcome changes.
  if(route==='watchlist_admission'){
   let shown=0;
   const known=new Set([...TRANSPORT_REASONS,...NOT_NOW_REASONS,...GONE_REASONS,...SETTLED_REASONS,'unresolved','source_changed','link_conflict','link_failed','evidence_unrecorded','needs_owner_review']);
   for(const [,outcome] of outcomes){
    if(outcome.class==='settled')continue;
    if(shown++>=5)break;
    try{console.log(JSON.stringify({event:'watchlist_identity_outcome',class:['transport','not_now','gone','definite','intent'].includes(outcome.class)?outcome.class:'other',reason:known.has(outcome.reason)?outcome.reason:'other',checked:outcome.checked===true,envelopePending:typeof outcome.envelopePending==='boolean'?outcome.envelopePending:null,attempts:Number.isInteger(outcome.attempts)?Math.min(Math.max(outcome.attempts,0),1000):null,retry:!!outcome.retryAt}));}catch{}
   }
  }
  // ADR 0184: the canonical Letterboxd claim of the ids whose Ratings link is now durable (after the facts and the settled pending document). Never throws, never delays the rating or the Event.
  // INACTIVE (the module's activation constant is off): nothing is requested and nothing is stored. ACTIVE: an id whose claim is not proved (refused, unknown, deferred, failed, not attempted for budget or cap) keeps a bounded
  // `claim_pending` entry that later ordinary steps serve, also when the id has left Diary page 1; a proved claim clears it. Attempts are bounded like every source retry and the entry stays visible after the last one.
  if(claimPairs.length&&typeof CanonicalLetterboxdClaim!=='undefined'){
   let claimed=null;
   if(remaining()>=WRITE_RESERVE_MS){
    try{claimed=await CanonicalLetterboxdClaim.ensureLetterboxdClaims(env,{pairs:claimPairs});}catch{claimed={state:'failed',results:[],unattempted:claimPairs.map(pair=>pair.lid)};}
   }
   const live=claimed?claimed.state!=='inactive':CanonicalLetterboxdClaim.LETTERBOXD_CLAIM_ACTIVATED===true;
   if(live){
    const proved=new Set((claimed?.results||[]).filter(result=>result.state==='written'||result.state==='already').map(result=>result.lid));
    const tried=new Set((claimed?.results||[]).map(result=>result.lid));
    const claimSet={},claimClear=[];
    for(const pair of claimPairs){
     const prior=stored.films[pair.lid]&&stored.films[pair.lid].reason===CLAIM_REASON?stored.films[pair.lid]:null;
     // a proved claim removes the pending entry, also the one the handoff created in this same step (not in the snapshot read at its start); a missing entry is a no-op
     if(proved.has(pair.lid)){claimClear.push(pair.lid);continue;}
     // an id the call did not try keeps its attempts and is due again at once; a tried and unproved one backs off like a review
     const attemptsNow=(Number(prior?.attempts)||0)+(tried.has(pair.lid)?1:0);
     claimSet[pair.lid]={reason:CLAIM_REASON,class:'intent',slug:null,tmdb:pair.tmdb,attempts:attemptsNow,streak:0,queuedAt:prior?.queuedAt||set[pair.lid]?.queuedAt||iso(now),lastAttemptAt:iso(now),nextAttemptAt:iso(tried.has(pair.lid)?now+reviewDelayMs(Math.max(attemptsNow,1)):now)};
    }
    counts.claim=claimed&&claimed.state==='complete'?'complete':claimed?'incomplete':'skipped';
    // The entries as this step left them (its own final write), so a claim write never replaces a change another writer made since.
    const afterStep=lid=>clear.includes(lid)?null:set[lid]?JSON.stringify(set[lid]):base.get(lid)??null;
    if(Object.keys(claimSet).length||claimClear.length){try{await LetterboxdFacts.updateDiaryIdentity(env,{set:claimSet,clear:claimClear,expect:Object.fromEntries([...Object.keys(claimSet),...claimClear].map(lid=>[lid,afterStep(lid)]))});}catch{counts.persistFailed=1;}}
   }
  }
  // Positive obligation accounting: EVERY outcome this step returns states explicitly whether a tagged
  // retained proof is still owed, derived from the final effective entry (this step's write, else the
  // stored entry; a cleared/settled entry proves absence). Early exits (active reservation, entry
  // changed, persist failed) are swept here too, so no caller ever infers "no obligation" from a
  // missing boolean.
  for(const item of wanted){
   const o=outcomes.get(item.lid);if(!plainObj(o))continue;
   // Absence is positively established only from a CONFIRMED durable state: the id's own write returned
   // (committed set/clear), or no write was attempted for it and this step's authoritative read of the entry
   // carried no envelope. A refused/failed/contended/unconfirmed write — or a lost final CAS where a competitor
   // may have installed a tag since the read — is UNKNOWN, reported as owed (never false).
   const unconfirmed=unknownIds.has(item.lid)||(attemptedIds.has(item.lid)&&!committedIds.has(item.lid));
   const eff=clear.includes(item.lid)?null:(set[item.lid]||stored.films[item.lid]||null);
   const owed=unconfirmed||!!(plainObj(eff?.admissionEnvelope)&&eff.admissionEnvelope.v===1);
   if(owed)o.envelopePending=true;else if(o.envelopePending!==true)o.envelopePending=false;
  }
  return {labels,counts,outcomes};
 }

 return {STEP_LIMIT,MAX_ATTEMPTS,STEP_BUDGET_MS,WRITE_RESERVE_MS,admissionConfirmed,verifyPage,verify,resolve,delayMs,classify,definiteReasons:[...DEFINITE_REASONS],unclassifiedReason,unclassifiedDelay,dispositionOf,visibleClass,reviewDelayMs,transportDelayMs,pageReason,TRANSPORT_REASONS,NOT_NOW_REASONS};
})();
