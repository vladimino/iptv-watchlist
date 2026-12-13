// AIR-825 / ADR 0241 slice S4b, INACTIVE Admin composition (owner decision 2026-12-09: implementation and ordinary delivery of an inactive composition, AIR-825 only). The pure composition behind
// `POST /api/admin/letterboxd/reverse-verification` (src/admin/letterboxd-reverse-verification.js): it binds a future, separately recorded Phase 1 GO to the exact approved scope and the live Phase 0
// pins, and composes the dormant transport (src/letterboxd-reverse-transport.js) with the dormant adapter's classifier. It is DEPLOYED INACTIVE: `REVERSE_VERIFICATION_GRANT` is `null`, so every
// execution request is refused BEFORE its first effect (no pin read, no fetch, no coordinator, no write) and a deploy authorizes nothing.
//
// PHASE 1 ONLY, READ/CLASSIFY ONLY. The transport is composed with `allowImport:false` and no zero-result recognizer: `resolveOrImport` refuses without fetching and `not_imported` is unreachable. No `acquire`,
// no route member, no Film, claim, evidence, refusal, receipt or Discovery write is ever made here. The only writes this composition can cause are the existing shared-cooldown rows the coordinator writes for a SENT
// 429/403/challenge (single recording: the transport records each response once through the coordinator, and nothing here records again). Phase 2 (an import), the recognizer slice, S7 and every other route are outside it.
//
// BINDING OF THE GO. The grant is a reviewed code constant, not a flag, an environment value or a new store: activating Phase 1 is a separate reviewed delivery that fills it with
// `{phase:'phase1', ids:[...exactly REVERSE_PHASE1_IDS], pinDigest, expiresAt}` for the then-live Phase 0 pins. The serving head SHA is recorded by the operator out of band (it cannot be inside the digest of the code that
// carries it). A request must name the same phase, the same three ids and the same `pinDigest`, and the digest of the pins read NOW must still equal it; anything else refuses without a request.
//
// NO DURABLE INTENT FOR PHASE 1 (owner decision 2026-12-09, variant A, https://trello.com/c/K4S88IeS#comment-6b19835e52673ca60847f394). Phase 1 is an operator-authorized bounded read/classify verification WITHOUT a new
// persistent intent/receipt store, migration or R2 operational authority. It therefore does NOT promise crash-safe exactly-once across repeated submissions and makes no durable one-shot or global budget claim: the bound is
// per invocation (the grant's exact scope and expiry, fresh strict pins, the shared cooldown, Watchlist priority, the physical send boundary and deadline, honest per-invocation accounting). It structurally cannot import
// (`allowImport:false`, no recognizer), so a repeated or lost-response submission can only read again. Phase 2 (an import) remains forbidden and requires a durable pre-send claim, read-first lost-reply reconciliation and a separate GO.
//
// WHAT IS COMPOSED PER ID (sequential, at least REVERSE_SPACING_MS between ids, composition-enforced; neither the adapter nor the transport sleeps): the injected `preflight` (TMDB movie-detail check and the indexed settled-pair read,
// for the two positive ids), then `transport.readState` and the adapter's `classifyReverseAnswer`. A stop (challenge, 403, 429, priority, cooldown, budget, deadline) or an unverified positive halts the rest as `not_attempted`.
import {createReverseTransport,searchFilmPaths,REVERSE_TRANSPORT_OPERATION_MS} from './letterboxd-reverse-transport.js';
import {classifyReverseAnswer} from './letterboxd-reverse-resolve.js';
import {isChallenge} from './letterboxd-identity.js';

export const REVERSE_VERIFICATION_ACTION='letterboxd_reverse_verification';
export const REVERSE_PHASE1_IDS=Object.freeze(['27205','603','128876']);
export const REVERSE_PHASE1_CONTROL='128876';
export const REVERSE_SPACING_MS=60000;
// The whole composition (pin re-reads, preflight, spacing waits, the transport reads and the classification) is bounded by ONE deadline: two spacing waits, three transport operations (each bounded by the transport's own
// 60 s) and a margin for the pin re-reads and preflights. Exhausting it is a typed stop; nothing is sent after it.
export const REVERSE_TOTAL_MS=2*REVERSE_SPACING_MS+3*60000+60000;
// Nothing is authorized by delivery. A later reviewed delivery fills this, for the pins read at execution time.
export const REVERSE_VERIFICATION_GRANT=null;
// The AIR-825 SEARCH DIAGNOSTIC has its OWN grant, separate from the fixed three-id Phase 1 grant above (a Phase 1 grant never authorizes it and it never widens Phase 1): `null` by default, so a deploy authorizes nothing.
// A later, separately approved delivery would fill it with `{phase:'search_diagnostic', ids:[<exactly one TMDB id>], pinDigest, expiresAt}` for one operator submission. It performs at most ONE physical GET of the exact search
// URL of that id (no TMDB preflight, no known-landing read, no redirect follow, no `/tmdb/` request, no retry, no second id) and retains only bounded structural counts (see `observeSearchStructure`).
// TEMPORARY GRANT (owner GO 2026-12-13 Madrid, https://trello.com/c/K4S88IeS#comment-6b1e5c7ba0a851626b17c478): the exact envelope for ONE search diagnostic of TMDB 27205 (one operator submission, at most one physical GET).
// It expires at `expiresAt` and is returned to `null` by a cleanup PR whatever the outcome; it is never extended or re-pinned without a new GO. The pins read at execution time must still equal `pinDigest`.
export const REVERSE_SEARCH_DIAGNOSTIC_GRANT=Object.freeze({phase:'search_diagnostic',ids:Object.freeze(['27205']),pinDigest:'P0.515d4c82e7d6d35e9f95961b56b5647b',expiresAt:'2026-12-13T13:00:00.000Z'});
export const REVERSE_DIAGNOSTIC_PHASE='search_diagnostic';
export const REVERSE_DIAGNOSTIC_TOTAL_MS=90000;

const plain=value=>!!value&&typeof value==='object'&&!Array.isArray(value);
const iso=ms=>new Date(ms).toISOString();
const sameIds=(left,right)=>Array.isArray(left)&&Array.isArray(right)&&left.length===right.length&&left.every((id,index)=>id===right[index]);
const denial=(reason,extra={})=>({ok:false,reason,...extra});

async function sha256Hex(text){
 const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text));
 return [...new Uint8Array(digest)].map(byte=>byte.toString(16).padStart(2,'0')).join('');
}

// Phase 0 pins, re-read at execution time: indexed single-row SELECTs, no write, no external request. A read that fails is `unreadable` and refuses; nothing is guessed.
// `readAdmission` is an optional injected read of the admission marker (state and generation).
export async function readPhase0Pins(env,{readAdmission=null,readRatings=null,now=Date.now}={}){
 const db=env?.DB;
 if(!db||typeof db.prepare!=='function')return {ok:false,unreadable:['database'],pins:null,digest:null};
 const unreadable=[];
 const first=async(name,sql,...binds)=>{try{return await db.prepare(sql).bind(...binds).first();}catch{unreadable.push(name);return undefined;}};
 const schema=await first('schema_version','SELECT version FROM schema_contract WHERE id = 1');
 const mode=await first('upstream_mode','SELECT mode FROM upstream_coordination WHERE id = 1');
 const cooldown=await first('cooldown','SELECT until_at FROM upstream_cooldown WHERE scope = ?','letterboxd');
 // Watchlist priority as one indexed read: any pending admission row that is due (the same shared Letterboxd check) means Watchlist work has priority. It is a priority component, not proof of an idle source pipeline.
 const due=await first('watchlist_due','SELECT 1 AS due FROM watchlist_admission_pending WHERE state = ? AND (next_retry_at IS NULL OR next_retry_at <= ?) LIMIT 1','pending',iso(now()));
 // The Letterboxd Sync Workflow: an unclosed slot (claimed or running) is a live run of its Ratings/Watchlist phases (the slot table's own CHECK ties `closed_at` to the terminal statuses); the executor mode row carries
 // the domain quarantine. Without a row the mode is `external`, whose writers leave no run record to observe, so it never proves idleness (see evaluateAuthorization).
 const live=await first('sync_slot','SELECT 1 AS live FROM letterboxd_slot WHERE status IN (?, ?) LIMIT 1','claimed','running');
 const syncMode=await first('sync_mode','SELECT mode, epoch, quarantine_reason FROM letterboxd_sync_mode WHERE id = 1');
 // The Watchlist domain marker: `writes` is `held` while an import detains the domain's writers.
 const watchlist=await first('watchlist_authority','SELECT mode, generation, writes FROM watchlist_authority WHERE id = 1');
 let admission=null;
 if(typeof readAdmission!=='function')unreadable.push('admission_marker');
 else{try{admission=await readAdmission();}catch{unreadable.push('admission_marker');}}
 // The Ratings pipeline from its own authoritative status reader (the leased, checkpointed run record): `idle` is the only proof of no live Ratings run.
 let ratings=null;
 if(typeof readRatings!=='function')unreadable.push('ratings_pipeline');
 else{try{ratings=await readRatings();}catch{unreadable.push('ratings_pipeline');}}
 // mandatory values are validated by type and range, never coerced: a missing or malformed one is unknown state
 const int=value=>Number.isInteger(value);
 if(!unreadable.includes('schema_version')&&!(plain(schema)&&int(schema.version)&&schema.version>0))unreadable.push('schema_version');
 if(!unreadable.includes('upstream_mode')&&!(plain(mode)&&typeof mode.mode==='string'&&mode.mode.length>0))unreadable.push('upstream_mode');
 if(!unreadable.includes('cooldown')&&cooldown!==null&&cooldown!==undefined&&!(plain(cooldown)&&Number.isSafeInteger(cooldown.until_at)&&cooldown.until_at>=0))unreadable.push('cooldown');
 if(!unreadable.includes('admission_marker')&&!(plain(admission)&&['r2','closed','d1'].includes(admission.state)&&int(admission.generation)&&admission.generation>=0))unreadable.push('admission_marker');
 if(!unreadable.includes('sync_mode')&&syncMode!==null&&syncMode!==undefined&&!(plain(syncMode)&&['external','switching','cloudflare'].includes(syncMode.mode)&&int(syncMode.epoch)&&syncMode.epoch>=0&&(syncMode.quarantine_reason===null||typeof syncMode.quarantine_reason==='string'&&syncMode.quarantine_reason.length>0&&syncMode.quarantine_reason.length<=60)))unreadable.push('sync_mode');
 if(!unreadable.includes('watchlist_authority')&&!(plain(watchlist)&&['epg','d1'].includes(watchlist.mode)&&int(watchlist.generation)&&watchlist.generation>=0&&['open','held'].includes(watchlist.writes)))unreadable.push('watchlist_authority');
 if(!unreadable.includes('ratings_pipeline')&&!(plain(ratings)&&['blocked','idle','running','isolated'].includes(ratings.pipeline)))unreadable.push('ratings_pipeline');
 if(unreadable.length)return {ok:false,unreadable,pins:null,digest:null};
 const pins={
  schemaVersion:schema.version,
  upstreamMode:mode.mode,
  cooldownUntil:cooldown?cooldown.until_at:null,
  watchlistDue:!!due,
  syncSlotLive:!!live,
  syncMode:syncMode?syncMode.mode:'external',
  syncEpoch:syncMode?syncMode.epoch:0,
  syncQuarantine:syncMode?syncMode.quarantine_reason:null,
  watchlistAuthority:{mode:watchlist.mode,generation:watchlist.generation,writes:watchlist.writes},
  ratingsPipeline:ratings.pipeline,
  admission:{state:admission.state,generation:admission.generation},
 };
 return {ok:true,unreadable:[],pins,digest:'P0.'+(await sha256Hex(JSON.stringify(pins))).slice(0,32)};
}

// The Ratings pipeline as a STRICT predicate over the RAW authoritative reads of the Ratings storage port: `storage` is `LetterboxdRatings.storageState(env)` and `document` is the PRESENCE-PRESERVING observation of the
// run document (`{present, value}`, from `LetterboxdRatings.readDocument`): `{present:false}` is a positively ABSENT document, while a present document whose JSON is null (or any non-record) is malformed, never absent. An
// UNAVAILABLE authority or read throws (the pin read treats it as unreadable); it is not `blocked`, which is a readable held authority or unsupported storage. `idle` only for a supported open storage and either a positively
// absent document or a valid TERMINAL run of the writer's own schema (`RUN_SCHEMA_VERSION` 1: finished, error or unknown) with a null lease; an isolation marker is `isolated`, a running record is `running`. Anything malformed
// THROWS (an invalid timestamp, an unknown state or step type, another schema version, a terminal record that still holds a lease). Minimal run-state/lease invariants of the writer only, not a general run validator.
export const RATINGS_RUN_SCHEMA_VERSION=1;
const validTime=value=>typeof value==='string'&&value.length>0&&Number.isFinite(Date.parse(value));
export function strictRatingsPipeline({storage,document}={}){
 if(!plain(storage)||typeof storage.supported!=='boolean'||typeof storage.authority!=='string')throw new Error('ratings storage malformed');
 if(storage.authority==='unavailable')throw new Error('ratings authority unavailable');
 if(storage.supported!==true||storage.authority!=='open')return 'blocked';
 if(!plain(document)||typeof document.present!=='boolean')throw new Error('ratings run observation malformed');
 if(document.present===false){
  if(document.value!==null&&document.value!==undefined)throw new Error('ratings run observation contradictory');
  return 'idle';
 }
 const run=document.value;
 if(!plain(run)||typeof run.state!=='string'||!['running','finished','error','unknown'].includes(run.state)||run.schemaVersion!==RATINGS_RUN_SCHEMA_VERSION)throw new Error('ratings run malformed');
 if(!validTime(run.startedAt)||run.updatedAt!==undefined&&run.updatedAt!==null&&!validTime(run.updatedAt))throw new Error('ratings run malformed');
 const lease=run.lease;
 if(!plain(lease)||!(lease.step===null||typeof lease.step==='string'&&lease.step.length>0)||!(lease.expiresAt===null||validTime(lease.expiresAt))||(lease.step===null)!==(lease.expiresAt===null))throw new Error('ratings run lease malformed');
 if(run.isolation!==undefined&&run.isolation!==null&&!plain(run.isolation))throw new Error('ratings run malformed');
 if(run.isolation)return 'isolated';
 if(run.state==='running')return 'running';
 // a terminal record holds no lease; a leftover one (live or not) contradicts it
 if(lease.step!==null)throw new Error('ratings terminal run holds a lease');
 return 'idle';
}

// The live-pin part of the decision, shared by Phase 1 and the search diagnostic so the two can never disagree about what "safe to send" means.
function decidePins(grant,request,pinsRead,now){
 if(!pinsRead||pinsRead.ok!==true||!plain(pinsRead.pins))return denial('pins_unreadable',{unreadable:pinsRead?.unreadable??['pins']});
 const {pins}=pinsRead;
 if(pins.upstreamMode!=='enforce')return denial('cooldown_not_enforced');
 if(pins.cooldownUntil!==null&&pins.cooldownUntil>now)return denial('upstream_cooldown',{until:pins.cooldownUntil});
 if(pins.watchlistDue!==false)return denial('yield_to_watchlist');
 if(pins.syncSlotLive!==false)return denial('sync_busy');
 if(pins.syncQuarantine!==null)return denial('sync_quarantined');
 // an `external` or `switching` executor leaves no run record for the Watchlist writer to observe: not provable idle, so it refuses (unknown is not idle)
 if(pins.syncMode!=='cloudflare')return denial('sync_not_cloudflare');
 if(pins.watchlistAuthority?.writes!=='open')return denial('watchlist_writes_held');
 // with the Letterboxd Sync on `cloudflare` the Watchlist writer is the D1 owner; an `epg` marker means the legacy writer still owns it, so the two writer-ownership records disagree
 if(pins.watchlistAuthority?.mode!=='d1')return denial('watchlist_owner_mismatch');
 if(pins.ratingsPipeline!=='idle')return denial('ratings_not_idle');
 if(typeof request.pinDigest!=='string'||request.pinDigest!==pinsRead.digest||grant.pinDigest!==pinsRead.digest)return denial('pin_mismatch');
 return {ok:true};
}

// The decision, pure. Order: grant first (nothing else is read for an absent grant), then scope, then the live pins. Every refusal is typed and precedes any request.
export function evaluateAuthorization({grant=REVERSE_VERIFICATION_GRANT,request,pinsRead=null,now=Date.now()}={}){
 if(grant===null||grant===undefined)return denial('no_grant');
 if(!plain(grant)||grant.phase!=='phase1'||!sameIds(grant.ids,REVERSE_PHASE1_IDS)||typeof grant.pinDigest!=='string'||!Number.isFinite(Date.parse(grant.expiresAt)))return denial('grant_invalid');
 if(Date.parse(grant.expiresAt)<=now)return denial('grant_expired');
 if(!plain(request)||request.phase!=='phase1')return denial('phase_not_authorized');
 if(!sameIds(request.ids,REVERSE_PHASE1_IDS))return denial('ids_not_authorized');
 return decidePins(grant,request,pinsRead,now);
}

// The decision of the search diagnostic, pure: its own grant, scope exactly ONE id, then the same live pins as Phase 1. A grant of another phase never authorizes it.
const TMDB_ID=/^[1-9]\d{0,11}$/;
export function evaluateDiagnosticAuthorization({grant=REVERSE_SEARCH_DIAGNOSTIC_GRANT,request,pinsRead=null,now=Date.now()}={}){
 if(grant===null||grant===undefined)return denial('no_grant');
 if(!plain(grant)||grant.phase!==REVERSE_DIAGNOSTIC_PHASE||!Array.isArray(grant.ids)||grant.ids.length!==1||typeof grant.ids[0]!=='string'||!TMDB_ID.test(grant.ids[0])||typeof grant.pinDigest!=='string'||!Number.isFinite(Date.parse(grant.expiresAt)))return denial('grant_invalid');
 if(Date.parse(grant.expiresAt)<=now)return denial('grant_expired');
 if(!plain(request)||request.phase!==REVERSE_DIAGNOSTIC_PHASE)return denial('phase_not_authorized');
 if(!sameIds(request.ids,grant.ids))return denial('ids_not_authorized');
 return decidePins(grant,request,pinsRead,now);
}

// Sanitized structural observation of one readState answer: classes, counts and typed capture facts only, never response text. It uses the SAME structural predicates as the transport's `readState` (the exact search URL for this
// id, complete markup, the candidate paths, the next-page marker): a page that does not satisfy them is an incomplete capture and never proof of absence. The recognizer stays separate and disabled.
const NEXT_PAGE=/<a\b[^>]*class="[^"]*\bnext\b[^"]*"/i; // identical to the transport's own marker
const COMPLETE_MARKUP=/<\/html\s*>\s*$/i;                // identical to the transport's completeness check
function observe(answer,tmdb){
 if(!plain(answer))return {answerKind:'unknown',capture:'unavailable',why:'no_answer'};
 if(answer.kind!=='response')return {answerKind:String(answer.kind||'unknown'),capture:'unavailable',why:'failure',cause:answer.cause??null,reason:answer.reason??null,stop:answer.stop===true};
 const html=typeof answer.html==='string'?answer.html:'';
 let url=null;try{url=new URL(String(answer.finalUrl));}catch{/* unreadable final URL */}
 const exactSearch=!!url&&url.origin==='https://letterboxd.com'&&!url.search&&url.pathname==='/search/'+encodeURIComponent('tmdb:'+tmdb)+'/';
 const filmLanding=!!url&&url.origin==='https://letterboxd.com'&&/^\/film\/[^/]+\/$/.test(url.pathname);
 const complete=COMPLETE_MARKUP.test(html);
 const candidateCount=searchFilmPaths(html).length;
 const nextPage=NEXT_PAGE.test(html);
 const out={answerKind:'response',status:answer.status,urlClass:exactSearch?'exact_search':filmLanding?'film':'other',bodyBytes:html.length,completeMarkup:complete,candidateCount,nextPage};
 if(answer.status===403||answer.status===429){out.capture='unavailable';out.why='signal';}
 else if(answer.status!==200){out.capture='incomplete';out.why='status_'+answer.status;}
 else if(!exactSearch){out.capture='incomplete';out.why=filmLanding?'film_page':'not_exact_search';}
 else if(!complete){out.capture='incomplete';out.why='incomplete_markup';}
 else{out.capture='complete';out.why=null;}
 return out;
}
// ===== the AIR-825 search diagnostic: bounded structural observation of ONE captured search answer =====
// Only classes and counts leave this function: never page text, a title, a slug, a URL, a header value or any other substring of the response. Every count is capped and every name is from a fixed vocabulary;
// any other `data-component-class` value is only counted, never retained. The two size facts are labelled by what they are: the decoded text length in UTF-16 code units (`html.length`) and the UTF-8 length of that decoded text,
// which is NOT the number of bytes on the wire. The counters are diagnostics, not a recognizer: an unknown markup shape or a client-rendered response may remain unknown, and absence of a detected challenge or of a recognized result
// is not proof of the underlying page semantics.
const COUNT_CAP=100000;
const cap=count=>Math.min(count,COUNT_CAP);
// A fixed vocabulary of explicitly recognized structural component classes. `LazyPoster` is the only name proven on a real Letterboxd page in this repository; the others are unproven alternates worth counting. ANY other
// attribute value is upstream text and is NEVER retained, whatever its spelling (a slug, a title or a token can be shaped like an identifier): it is only counted, as unknown tags and a distinct-unknown count.
const KNOWN_COMPONENTS=Object.freeze(['LazyPoster','FilmPoster','Poster']);
const MARKER_ATTRIBUTES=Object.freeze(['data-item-link','data-target-link','data-film-link','data-film-slug','data-film-id','data-item-slug','data-item-id','data-item-name']);
const NO_RESULTS_PHRASES=Object.freeze([/\bno\s+(?:matches|results)\b/i,/\bcouldn['\u2019]t\s+find\b/i,/\bno\s+films?\s+(?:found|match)/i]);
const FILM_HREF=/^(?:https:\/\/letterboxd\.com)?\/film\/[a-z0-9-]+\/?$/;
const attrValues=(text,name)=>[...text.matchAll(new RegExp('\\b'+name+'\\s*=\\s*(?:"([^"]*)"|\'([^\']*)\')','gi'))].map(match=>match[1]??match[2]??'');
export function observeSearchStructure(html){
 const text=typeof html==='string'?html:'';
 const components=new Map(),unknown=new Set();
 let unknownTags=0;
 for(const name of attrValues(text,'data-component-class')){
  if(KNOWN_COMPONENTS.includes(name))components.set(name,(components.get(name)||0)+1);
  else{unknownTags++;if(unknown.size<COUNT_CAP)unknown.add(name);}
 }
 const componentClasses=KNOWN_COMPONENTS.filter(name=>components.has(name)).map(name=>({name,count:cap(components.get(name))}));
 const attributes={};
 for(const name of MARKER_ATTRIBUTES)attributes[name]=cap((text.match(new RegExp('\\b'+name+'\\s*=','gi'))||[]).length);
 const hrefs=attrValues(text,'href').filter(value=>FILM_HREF.test(value));
 return {
  textLengthUtf16:text.length,
  utf8BytesOfDecodedText:new TextEncoder().encode(text).length,
  completeMarkup:COMPLETE_MARKUP.test(text),
  nextPage:NEXT_PAGE.test(text),
  candidateCount:searchFilmPaths(text).length,
  lazyPosterTags:cap(components.get('LazyPoster')||0),
  componentClasses,
  unknownComponentTags:cap(unknownTags),
  unknownComponentDistinct:cap(unknown.size),
  attributes,
  filmHrefs:cap(hrefs.length),
  distinctFilmHrefs:cap(new Set(hrefs).size),
  searchResultItems:cap((text.match(/\bclass\s*=\s*"[^"]*\bsearch-result\b[^"]*"/gi)||[]).length),
  reactComponentTags:cap((text.match(/\bclass\s*=\s*"[^"]*\breact-component\b[^"]*"/gi)||[]).length),
  scriptTags:cap((text.match(/<script\b/gi)||[]).length),
  noResultsClass:/\bclass\s*=\s*"[^"]*\bno-results?\b/i.test(text),
  noResultsPhrase:NO_RESULTS_PHRASES.some(pattern=>pattern.test(text)),
 };
}
const locationClass=(location,base)=>{
 if(typeof location!=='string'||!location)return 'none';
 let target;try{target=new URL(location,base);}catch{return 'other';}
 if(target.origin!=='https://letterboxd.com')return 'other';
 if(/^\/tmdb\//.test(target.pathname))return 'tmdb_import';
 if(/^\/film\/[^/]+\/$/.test(target.pathname))return 'film';
 if(/^\/search\//.test(target.pathname))return 'search';
 return 'other';
};
// -> the Phase 1 observation facts (status, urlClass, capture, why) plus the structural counters and the redirect and content classes of the ONE captured answer. `bodyBytes` is deliberately absent (it was a UTF-16 length).
export function observeSearchCapture(answer,tmdb){
 const base=observe(answer,tmdb);
 delete base.bodyBytes;
 if(base.answerKind!=='response')return base;
 const html=typeof answer.html==='string'?answer.html:'';
 const type=answer.headers?.get?.('content-type');
 base.contentType=typeof type==='string'&&/text\/html/i.test(type)?'html':typeof type==='string'&&type?'other':'none';
 base.redirect=answer.status>=300&&answer.status<400?locationClass(answer.headers?.get?.('location'),answer.finalUrl):'none';
 base.challenge=isChallenge(answer.status,answer.headers,html);
 base.structure=observeSearchStructure(html);
 return base;
}

// the control reads `complete_zero_result` ONLY for a complete capture of the exact search page with no candidate and no next page that the adapter did not classify as a stop (a challenge page behind a 200 is a stop)
const zeroResultOf=(observation,verdict)=>observation.capture==='unavailable'?'unavailable':observation.capture==='complete'&&observation.candidateCount===0&&!observation.nextPage&&verdict?.stop!==true?'complete_zero_result':'not_observed';
const classifyFetch=url=>{url=String(url);return /\/tmdb\/\d+/.test(url)?'tmdb_import':/\/search\//.test(url)?'search':/boxd\.it\//.test(url)?'shortlink':/\/film\//.test(url)?'film':'other';};
const STOP=Symbol('composition_deadline');
const deadlineError=()=>Object.assign(new Error('composition deadline'),{code:'composition_deadline'});
// One deadline for a bounded unit of work, usable by the route for the awaits that precede runPhase1 (the initial pin read and the one-shot claim): resolves `{expired:true}` when the budget ends first.
export async function withinDeadline(endsAt,work){
 const remaining=endsAt-Date.now();
 if(!(remaining>0))return {expired:true};
 let timer;
 try{return await Promise.race([Promise.resolve().then(work).then(value=>({value})),new Promise(resolve=>{timer=setTimeout(()=>resolve({expired:true}),remaining);})]);}
 finally{clearTimeout(timer);}
}

// Composition of one Phase 1 run. Every dependency is injected; an incomplete composition refuses before the first effect.
// ONE deadline bounds the whole composition (the route starts it before the initial pin read and passes `endsAt`): every await races it, and it is LATCHED and re-read at every PHYSICAL send of both the preflight and the transport,
// so late-resolving work (a delayed guard, lookup or preflight that wins no race) can never start another request; the remaining time also caps the transport's own operation deadline. Exhaustion is the typed stop
// `composition_deadline_exceeded`.
// -> {ok:false, reason} | {ok:true, outcomes:[{tmdb, outcome, state?, reason?, stop?, evidence?, observation?, requests}], stopped:null|{tmdb, reason}, control:{...}, requests}
// `requests` per outcome is THIS operation's own accounting `{preflight:{total}, transport:{total, search, shortlink, film, tmdb_import, other}}`; the top-level `requests` is the cumulative total of the run, including stopped operations.
export async function runPhase1(deps={}){
 const required=['env','fetchImpl','coordinator','tools','preflight','yieldToWatchlist','recheckPins','sleep'];
 const missing=required.filter(name=>deps[name]===undefined||deps[name]===null);
 const coordinator=deps.coordinator;
 if(missing.length||!plain(coordinator)||['peek','after','fetch','guard'].some(name=>typeof coordinator[name]!=='function'))return denial('composition_incomplete',{missing:missing.length?missing:['coordinator']});
 if(!sameIds(deps.ids,REVERSE_PHASE1_IDS))return denial('ids_not_authorized');
 const {env,fetchImpl,tools,preflight,yieldToWatchlist,recheckPins,sleep}=deps;
 const clock=typeof deps.now==='function'?deps.now:Date.now;
 const spacingMs=Number.isFinite(deps.spacingMs)&&deps.spacingMs>=0?deps.spacingMs:REVERSE_SPACING_MS;
 const totalMs=Number.isFinite(deps.totalMs)&&deps.totalMs>0?deps.totalMs:REVERSE_TOTAL_MS;
 const endsAt=Number.isFinite(deps.endsAt)?deps.endsAt:Date.now()+totalMs;
 const latch={expired:false};
 const over=()=>latch.expired||!(endsAt-Date.now()>0);
 const within=async work=>{
  const result=await withinDeadline(endsAt,work);
  if(result.expired){latch.expired=true;return STOP;}
  if(over()){latch.expired=true;return STOP;}
  return result.value;
 };
 const counts={preflight:{total:0},transport:{total:0,search:0,shortlink:0,film:0,tmdb_import:0,other:0}};
 // the PHYSICAL send boundary: nothing starts after the outer deadline, whatever delayed guard or lookup resumes late
 const physicalTransport=(...args)=>{if(over()){latch.expired=true;throw deadlineError();}counts.transport.total++;counts.transport[classifyFetch(args[0])]++;return fetchImpl(...args);};
 const physicalPreflight=(...args)=>{if(over()){latch.expired=true;throw deadlineError();}counts.preflight.total++;return fetchImpl(...args);};
 const snapshot=()=>({preflight:{...counts.preflight},transport:{...counts.transport}});
 const delta=from=>({preflight:{total:counts.preflight.total-from.preflight.total},transport:Object.fromEntries(Object.keys(counts.transport).map(key=>[key,counts.transport[key]-from.transport[key]]))});
 const outcomes=[];
 let stopped=null;
 let control=null;
 let opStart=snapshot();
 const halt=(tmdb,reason,entry)=>{stopped={tmdb,reason};outcomes.push({tmdb,...entry,reason,requests:delta(opStart)});};
 for(let index=0;index<REVERSE_PHASE1_IDS.length;index++){
  const tmdb=REVERSE_PHASE1_IDS[index];
  if(stopped){outcomes.push({tmdb,outcome:'not_attempted',reason:'after_stop',requests:delta(snapshot())});continue;}
  opStart=snapshot();
  const isControl=tmdb===REVERSE_PHASE1_CONTROL;
  if(index>0){
   let slept;try{slept=await within(()=>sleep(spacingMs));}catch{halt(tmdb,'spacing_failed',{outcome:'not_attempted'});continue;}
   if(slept===STOP){halt(tmdb,'composition_deadline_exceeded',{outcome:'not_attempted'});continue;}
  }
  // the pins and the priority are verified again at this effect boundary: a changed or unreadable pin stops the rest
  let pinCheck;try{pinCheck=await within(()=>recheckPins());}catch{pinCheck={ok:false,reason:'pins_unreadable'};}
  if(pinCheck===STOP){halt(tmdb,'composition_deadline_exceeded',{outcome:'not_attempted'});continue;}
  if(!plain(pinCheck)||pinCheck.ok!==true){halt(tmdb,'pins_changed:'+(plain(pinCheck)&&typeof pinCheck.reason==='string'?pinCheck.reason:'unknown'),{outcome:'not_attempted'});continue;}
  if(!isControl){
   // only an AFFIRMATIVE ineligibility (kind:'ineligible') leaves the set; an uncertain or stopped preflight is not an answer and halts. Its sends go through the latched physical boundary.
   let pre;try{pre=await within(()=>preflight(tmdb,{fetchImpl:physicalPreflight}));}catch{pre={ok:false,kind:'uncertain',reason:'preflight_unavailable'};}
   if(pre===STOP){halt(tmdb,'composition_deadline_exceeded',{outcome:'not_attempted'});continue;}
   if(plain(pre)&&pre.ok===true){/* eligible */}
   else if(plain(pre)&&pre.kind==='ineligible'){outcomes.push({tmdb,outcome:'left_set',reason:typeof pre.reason==='string'?pre.reason:'ineligible',requests:delta(opStart)});continue;}
   else{halt(tmdb,'preflight_'+(plain(pre)&&pre.kind==='stop'?'stop':'uncertain')+(plain(pre)&&typeof pre.reason==='string'?':'+pre.reason:''),{outcome:'not_attempted'});continue;}
  }
  // the transport's own operation deadline is capped by what is left of the outer one
  const left=endsAt-Date.now();
  if(!(left>0)){latch.expired=true;halt(tmdb,'composition_deadline_exceeded',{outcome:'not_attempted'});continue;}
  // read/classify only: allowImport is false and no recognizer is given, so no /tmdb/ request and no not_imported answer are reachable from this composition.
  const transport=createReverseTransport({authorized:true,allowImport:false,fetchImpl:physicalTransport,coordinator,env,knownLanding:deps.knownLanding,yieldToWatchlist,operationMs:Math.min(REVERSE_TRANSPORT_OPERATION_MS,left)});
  let answer;
  try{answer=await within(()=>transport.readState({tmdb}));}catch{answer={kind:'failure',cause:'network'};}
  if(answer===STOP){halt(tmdb,'composition_deadline_exceeded',{outcome:'not_attempted'});continue;}
  let verdict,classified=true;
  try{verdict=await within(()=>classifyReverseAnswer(answer,{tmdb,tools,now:iso(clock())}));}
  catch{verdict={state:'unresolved',reason:'classification_failed'};classified=false;}
  // an unknown or malformed classification is never a successful capture
  if(verdict!==STOP&&!(plain(verdict)&&typeof verdict.state==='string'))classified=false;
  // when the transport's own operation deadline was CAPPED by what was left of the composition budget, its expiry IS the composition deadline (the two timers race at the same instant): one typed stop either way
  if(verdict!==STOP&&left<REVERSE_TRANSPORT_OPERATION_MS&&plain(verdict)&&verdict.reason==='operation_deadline_exceeded')verdict=STOP;
  if(verdict===STOP){halt(tmdb,'composition_deadline_exceeded',{outcome:'classified',state:'unresolved'});continue;}
  const observation=observe(answer,tmdb);
  const entry={tmdb,outcome:'classified',state:verdict.state,reason:verdict.reason??null,stop:verdict.stop===true,requests:delta(opStart),observation};
  // the verified relation facts and the proof digest, sanitized (no response text)
  if(verdict.state==='verified')entry.evidence={lid:verdict.lid,slug:verdict.slug,path:verdict.path,title:verdict.title,year:verdict.year,proofDigest:verdict.proofDigest,observedAt:verdict.observedAt};
  outcomes.push(entry);
  if(isControl)control={tmdb,zeroResult:classified?zeroResultOf(observation,verdict):'not_observed',capture:observation.capture,why:classified?observation.why:'classification_failed',state:verdict.state,reason:verdict.reason??null,observation};
  // stop conditions of the runbook: a transport stop, or an unverified positive (the control id is expected to be unresolved: it only captures the zero-result shape read-only)
  if(verdict.stop===true||(!isControl&&verdict.state!=='verified'))stopped={tmdb,reason:verdict.reason??verdict.state};
 }
 return {ok:true,outcomes,stopped,control:control||{tmdb:REVERSE_PHASE1_CONTROL,zeroResult:'unavailable',capture:'unavailable',why:'control_not_attempted',state:null,reason:'control_not_attempted',observation:null},requests:snapshot()};
}

// Composition of ONE search diagnostic (AIR-825). Every dependency is injected; an incomplete composition refuses before the first effect. It performs at most ONE physical send, counted at the physical boundary and refused
// there a second time regardless of what a caller does: no preflight (so no TMDB request), no known-landing lookup, no recognizer, no `/tmdb/` request, no redirect follow, no retry and no second id. The pins are verified
// again at the effect boundary and the whole composition is bounded by ONE deadline. A stop (challenge, 403, 429, priority, cooldown, deadline) is typed and final.
// -> {ok:false, reason} | {ok:true, outcome:'captured'|'stopped'|'failed', tmdb, observation, stopped:null|{reason}, failure:null|{cause, reason}, requests:{preflight:{total:0}, transport:{...}}}
// `captured`: a response was received and observed (`observation.capture` says `complete` or `incomplete`; a legitimate 3xx is a capture and is never followed). `stopped`: a typed stop (priority, cooldown, signal, challenge, deadline, changed pins).
// `failed`: no response could be captured (a body cut at the byte cap, an unreadable body, a thrown or timed-out request): the preserved cause/reason, NO structure, NO retry.
export async function runSearchDiagnostic(deps={}){
 const required=['env','fetchImpl','coordinator','yieldToWatchlist','recheckPins'];
 const missing=required.filter(name=>deps[name]===undefined||deps[name]===null);
 const coordinator=deps.coordinator;
 if(missing.length||!plain(coordinator)||['peek','after','fetch','guard'].some(name=>typeof coordinator[name]!=='function'))return denial('composition_incomplete',{missing:missing.length?missing:['coordinator']});
 if(!Array.isArray(deps.ids)||deps.ids.length!==1||typeof deps.ids[0]!=='string'||!TMDB_ID.test(deps.ids[0]))return denial('ids_not_authorized');
 const tmdb=deps.ids[0];
 const {env,fetchImpl,yieldToWatchlist,recheckPins}=deps;
 const totalMs=Number.isFinite(deps.totalMs)&&deps.totalMs>0?deps.totalMs:REVERSE_DIAGNOSTIC_TOTAL_MS;
 const endsAt=Number.isFinite(deps.endsAt)?deps.endsAt:Date.now()+totalMs;
 const latch={expired:false};
 const over=()=>latch.expired||!(endsAt-Date.now()>0);
 const within=async work=>{
  const result=await withinDeadline(endsAt,work);
  if(result.expired||over()){latch.expired=true;return STOP;}
  return result.value;
 };
 const counts={transport:{total:0,search:0,shortlink:0,film:0,tmdb_import:0,other:0}};
 const physical=(...args)=>{
  if(over()){latch.expired=true;throw deadlineError();}
  if(counts.transport.total>=1)throw Object.assign(new Error('search diagnostic send limit'),{code:'send_limit'});
  counts.transport.total++;counts.transport[classifyFetch(args[0])]++;
  return fetchImpl(...args);
 };
 const requests=()=>({preflight:{total:0},transport:{...counts.transport}});
 const stop=(reason,observation=null)=>({ok:true,outcome:'stopped',tmdb,observation,stopped:{reason},failure:null,requests:requests()});
 let pinCheck;try{pinCheck=await within(()=>recheckPins());}catch{pinCheck={ok:false,reason:'pins_unreadable'};}
 if(pinCheck===STOP)return stop('composition_deadline_exceeded');
 if(!plain(pinCheck)||pinCheck.ok!==true)return stop('pins_changed:'+(plain(pinCheck)&&typeof pinCheck.reason==='string'?pinCheck.reason:'unknown'));
 const left=endsAt-Date.now();
 if(!(left>0)){latch.expired=true;return stop('composition_deadline_exceeded');}
 // no `knownLanding`, no recognizer and `allowImport:false`: the transport can only capture the exact search page, once
 const transport=createReverseTransport({authorized:true,allowImport:false,fetchImpl:physical,coordinator,env,yieldToWatchlist,operationMs:Math.min(REVERSE_TRANSPORT_OPERATION_MS,left)});
 let answer;
 try{answer=await within(()=>transport.captureSearch({tmdb}));}catch{answer={kind:'failure',cause:'network'};}
 if(answer===STOP)return stop('composition_deadline_exceeded');
 const observation=observeSearchCapture(answer,tmdb);
 // a transport FAILURE that is not a typed stop (a body cut at the byte cap, an unreadable body, a thrown or timed-out request) is NOT a capture: the outcome is `failed` with the preserved reason/cause, no structure and no retry
 if(plain(answer)&&answer.kind==='failure'&&answer.stop!==true)return {ok:true,outcome:'failed',tmdb,observation,stopped:null,failure:{cause:typeof answer.cause==='string'?answer.cause:null,reason:typeof answer.reason==='string'?answer.reason:null},requests:requests()};
 if(!plain(answer)||(answer.kind!=='response'&&answer.kind!=='failure'))return {ok:true,outcome:'failed',tmdb,observation,stopped:null,failure:{cause:null,reason:'no_answer'},requests:requests()};
 if(plain(answer)&&answer.kind==='failure'&&answer.stop===true)return stop(typeof answer.reason==='string'?answer.reason:'transport_stop',observation);
 if(plain(answer)&&answer.kind==='response'&&(observation.capture==='unavailable'||observation.challenge===true))return stop(observation.challenge===true?'challenge':'signal',observation);
 return {ok:true,outcome:'captured',tmdb,observation,stopped:null,failure:null,requests:requests()};
}
