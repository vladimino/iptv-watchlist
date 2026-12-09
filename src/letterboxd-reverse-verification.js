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
// WHAT IS COMPOSED PER ID (sequential, at least REVERSE_SPACING_MS between ids, composition-enforced; neither the adapter nor the transport sleeps): the injected `preflight` (TMDB movie-detail check and the indexed settled-pair read,
// for the two positive ids), then `transport.readState` and the adapter's `classifyReverseAnswer`. A stop (challenge, 403, 429, priority, cooldown, budget, deadline) or an unverified positive halts the rest as `not_attempted`.
import {createReverseTransport} from './letterboxd-reverse-transport.js';
import {classifyReverseAnswer} from './letterboxd-reverse-resolve.js';

export const REVERSE_VERIFICATION_ACTION='letterboxd_reverse_verification';
export const REVERSE_PHASE1_IDS=Object.freeze(['27205','603','128876']);
export const REVERSE_PHASE1_CONTROL='128876';
export const REVERSE_SPACING_MS=60000;
// Nothing is authorized by delivery. A later reviewed delivery fills this, for the pins read at execution time.
export const REVERSE_VERIFICATION_GRANT=null;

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
export async function readPhase0Pins(env,{readAdmission=null,now=Date.now}={}){
 const db=env?.DB;
 if(!db||typeof db.prepare!=='function')return {ok:false,unreadable:['database'],pins:null,digest:null};
 const unreadable=[];
 const first=async(name,sql,...binds)=>{try{return await db.prepare(sql).bind(...binds).first();}catch{unreadable.push(name);return undefined;}};
 const schema=await first('schema_version','SELECT version FROM schema_contract WHERE id = 1');
 const mode=await first('upstream_mode','SELECT mode FROM upstream_coordination WHERE id = 1');
 const cooldown=await first('cooldown','SELECT until_at FROM upstream_cooldown WHERE scope = ?','letterboxd');
 // Watchlist priority as one indexed read: any pending admission row that is due (the same shared Letterboxd check) means Watchlist work has priority.
 const due=await first('watchlist_due','SELECT 1 AS due FROM watchlist_admission_pending WHERE state = ? AND (next_retry_at IS NULL OR next_retry_at <= ?) LIMIT 1','pending',iso(now()));
 let admission=null;
 if(typeof readAdmission==='function'){try{admission=await readAdmission();}catch{unreadable.push('admission_marker');}}
 if(unreadable.length)return {ok:false,unreadable,pins:null,digest:null};
 const pins={
  schemaVersion:Number.isInteger(Number(schema?.version))?Number(schema.version):null,
  upstreamMode:typeof mode?.mode==='string'?mode.mode:null,
  cooldownUntil:cooldown&&Number.isFinite(Number(cooldown.until_at))?Number(cooldown.until_at):null,
  watchlistDue:!!due,
  admission:plain(admission)?{state:admission.state??null,generation:admission.generation??null}:null,
 };
 return {ok:true,unreadable:[],pins,digest:'P0.'+(await sha256Hex(JSON.stringify(pins))).slice(0,32)};
}

// The decision, pure. Order: grant first (nothing else is read for an absent grant), then scope, then the live pins. Every refusal is typed and precedes any request.
export function evaluateAuthorization({grant=REVERSE_VERIFICATION_GRANT,request,pinsRead=null,now=Date.now()}={}){
 if(grant===null||grant===undefined)return denial('no_grant');
 if(!plain(grant)||grant.phase!=='phase1'||!sameIds(grant.ids,REVERSE_PHASE1_IDS)||typeof grant.pinDigest!=='string'||!Number.isFinite(Date.parse(grant.expiresAt)))return denial('grant_invalid');
 if(Date.parse(grant.expiresAt)<=now)return denial('grant_expired');
 if(!plain(request)||request.phase!=='phase1')return denial('phase_not_authorized');
 if(!sameIds(request.ids,REVERSE_PHASE1_IDS))return denial('ids_not_authorized');
 if(!pinsRead||pinsRead.ok!==true||!plain(pinsRead.pins))return denial('pins_unreadable',{unreadable:pinsRead?.unreadable??['pins']});
 const {pins}=pinsRead;
 if(pins.upstreamMode!=='enforce')return denial('cooldown_not_enforced');
 if(pins.cooldownUntil!==null&&pins.cooldownUntil>now)return denial('upstream_cooldown',{until:pins.cooldownUntil});
 if(pins.watchlistDue!==false)return denial('yield_to_watchlist');
 if(typeof request.pinDigest!=='string'||request.pinDigest!==pinsRead.digest||grant.pinDigest!==pinsRead.digest)return denial('pin_mismatch');
 return {ok:true};
}

// Composition of one Phase 1 run. Every dependency is injected; an incomplete composition refuses before the first effect.
// -> {ok:false, reason} | {ok:true, outcomes:[{tmdb, outcome, state?, reason?, stop?}], stopped:null|{tmdb, reason}}
export async function runPhase1(deps={}){
 const required=['env','fetchImpl','coordinator','tools','preflight','yieldToWatchlist','sleep'];
 const missing=required.filter(name=>deps[name]===undefined||deps[name]===null);
 const coordinator=deps.coordinator;
 if(missing.length||!plain(coordinator)||['peek','after','fetch','guard'].some(name=>typeof coordinator[name]!=='function'))return denial('composition_incomplete',{missing:missing.length?missing:['coordinator']});
 if(!sameIds(deps.ids,REVERSE_PHASE1_IDS))return denial('ids_not_authorized');
 const {env,fetchImpl,tools,preflight,yieldToWatchlist,sleep}=deps;
 const clock=typeof deps.now==='function'?deps.now:Date.now;
 const spacingMs=Number.isFinite(deps.spacingMs)&&deps.spacingMs>=0?deps.spacingMs:REVERSE_SPACING_MS;
 // read/classify only: allowImport is false and no recognizer is given, so no /tmdb/ request and no not_imported answer are reachable from this composition.
 const transport=createReverseTransport({authorized:true,allowImport:false,fetchImpl,coordinator,env,knownLanding:deps.knownLanding,yieldToWatchlist});
 const outcomes=[];
 let stopped=null;
 for(let index=0;index<REVERSE_PHASE1_IDS.length;index++){
  const tmdb=REVERSE_PHASE1_IDS[index];
  if(stopped){outcomes.push({tmdb,outcome:'not_attempted',reason:'after_stop'});continue;}
  const control=tmdb===REVERSE_PHASE1_CONTROL;
  if(index>0){try{await sleep(spacingMs);}catch{stopped={tmdb,reason:'spacing_failed'};outcomes.push({tmdb,outcome:'not_attempted',reason:'spacing_failed'});continue;}}
  if(!control){
   let pre;
   try{pre=await preflight(tmdb);}catch{pre={ok:false,reason:'preflight_unavailable'};}
   if(!plain(pre)||pre.ok!==true){outcomes.push({tmdb,outcome:'left_set',reason:plain(pre)&&typeof pre.reason==='string'?pre.reason:'preflight_refused'});continue;}
  }
  let answer;
  try{answer=await transport.readState({tmdb});}catch{answer={kind:'failure',cause:'network'};}
  let verdict;
  try{verdict=await classifyReverseAnswer(answer,{tmdb,tools,now:iso(clock())});}
  catch{verdict={state:'unresolved',reason:'classification_failed'};}
  const entry={tmdb,outcome:'classified',state:verdict.state,reason:verdict.reason??null,stop:verdict.stop===true};
  outcomes.push(entry);
  // stop conditions of the runbook: a transport stop, or an unverified positive (the control id is expected to be unresolved: it only captures the zero-result shape read-only)
  if(verdict.stop===true||(!control&&verdict.state!=='verified'))stopped={tmdb,reason:verdict.reason??verdict.state};
 }
 return {ok:true,outcomes,stopped};
}
