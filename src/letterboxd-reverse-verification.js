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
// ONE-SHOT PERMISSION IS NOT THIS CONSTANT. Filling the constant is NOT sufficient to execute: the route (src/admin/letterboxd-reverse-verification.js) additionally requires a durable confirmation/intent/receipt claimed BEFORE the first
// effect (the existing AdminActions pattern, runbook item 6), which is deliberately NOT delivered here: the Worker supplies no intent mechanism, so a `run` is structurally refused even with a grant. A future, separately
// reviewed execution delivery must add that durable claim (pre-send, compare-and-swap, never released) and its receipt before any run can happen.
//
// WHAT IS COMPOSED PER ID (sequential, at least REVERSE_SPACING_MS between ids, composition-enforced; neither the adapter nor the transport sleeps): the injected `preflight` (TMDB movie-detail check and the indexed settled-pair read,
// for the two positive ids), then `transport.readState` and the adapter's `classifyReverseAnswer`. A stop (challenge, 403, 429, priority, cooldown, budget, deadline) or an unverified positive halts the rest as `not_attempted`.
import {createReverseTransport} from './letterboxd-reverse-transport.js';
import {classifyReverseAnswer} from './letterboxd-reverse-resolve.js';

export const REVERSE_VERIFICATION_ACTION='letterboxd_reverse_verification';
export const REVERSE_PHASE1_IDS=Object.freeze(['27205','603','128876']);
export const REVERSE_PHASE1_CONTROL='128876';
export const REVERSE_SPACING_MS=60000;
// The whole composition (pin re-reads, preflight, spacing waits, the transport reads and the classification) is bounded by ONE deadline: two spacing waits, three transport operations (each bounded by the transport's own
// 60 s) and a margin for the pin re-reads and preflights. Exhausting it is a typed stop; nothing is sent after it.
export const REVERSE_TOTAL_MS=2*REVERSE_SPACING_MS+3*60000+60000;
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
 // Watchlist priority as one indexed read: any pending admission row that is due (the same shared Letterboxd check) means Watchlist work has priority. It is a priority component, not proof of an idle pipeline.
 const due=await first('watchlist_due','SELECT 1 AS due FROM watchlist_admission_pending WHERE state = ? AND (next_retry_at IS NULL OR next_retry_at <= ?) LIMIT 1','pending',iso(now()));
 // The Letterboxd Sync Workflow (Ratings and Watchlist): a claimed or running slot is a live run; the executor mode row carries the domain quarantine (no row means external, epoch 0 per the schema contract).
 const live=await first('sync_slot','SELECT 1 AS live FROM letterboxd_slot WHERE status IN (?, ?) LIMIT 1','claimed','running');
 const syncMode=await first('sync_mode','SELECT mode, epoch, quarantine_reason FROM letterboxd_sync_mode WHERE id = 1');
 let admission=null;
 if(typeof readAdmission!=='function')unreadable.push('admission_marker');
 else{try{admission=await readAdmission();}catch{unreadable.push('admission_marker');}}
 // mandatory values: a missing or malformed one is unknown state, never an ordinary null
 if(!unreadable.includes('schema_version')&&!(schema&&Number.isInteger(Number(schema.version))))unreadable.push('schema_version');
 if(!unreadable.includes('upstream_mode')&&!(mode&&typeof mode.mode==='string'))unreadable.push('upstream_mode');
 if(!unreadable.includes('cooldown')&&cooldown&&!Number.isFinite(Number(cooldown.until_at)))unreadable.push('cooldown');
 if(!unreadable.includes('admission_marker')&&!(plain(admission)&&admission.state!=null&&admission.generation!=null))unreadable.push('admission_marker');
 if(!unreadable.includes('sync_mode')&&syncMode&&!(typeof syncMode.mode==='string'&&Number.isInteger(Number(syncMode.epoch))))unreadable.push('sync_mode');
 if(unreadable.length)return {ok:false,unreadable,pins:null,digest:null};
 const pins={
  schemaVersion:Number(schema.version),
  upstreamMode:mode.mode,
  cooldownUntil:cooldown?Number(cooldown.until_at):null,
  watchlistDue:!!due,
  syncSlotLive:!!live,
  syncMode:syncMode?syncMode.mode:'external',
  syncEpoch:syncMode?Number(syncMode.epoch):0,
  syncQuarantine:syncMode&&syncMode.quarantine_reason?String(syncMode.quarantine_reason):null,
  admission:{state:admission.state,generation:admission.generation},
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
 if(pins.syncSlotLive!==false)return denial('sync_busy');
 if(pins.syncQuarantine!==null)return denial('sync_quarantined');
 if(typeof request.pinDigest!=='string'||request.pinDigest!==pinsRead.digest||grant.pinDigest!==pinsRead.digest)return denial('pin_mismatch');
 return {ok:true};
}

// Sanitized structural observation of one readState answer: classes and counts only, never response text. A zero-result control is `complete_zero_result` ONLY for a complete 200 search page with no candidate,
// no next page and no challenge; anything else says why it is not (unreadable, ambiguous, other page, failure), and is never reported as a successful control.
function observe(answer){
 if(!plain(answer))return {answerKind:'unknown',zeroResult:'unavailable'};
 if(answer.kind!=='response')return {answerKind:String(answer.kind||'unknown'),cause:answer.cause??null,reason:answer.reason??null,stop:answer.stop===true,zeroResult:'unavailable'};
 const html=typeof answer.html==='string'?answer.html:'';
 let path='';try{path=new URL(String(answer.finalUrl)).pathname;}catch{}
 const urlClass=/^\/search\/tmdb%3A\d+\/?$/.test(path)||/^\/search\/tmdb:\d+\/?$/.test(path)?'search':/^\/film\/[^/]+\/?$/.test(path)?'film':'other';
 const candidateCount=(html.match(/data-item-link=/g)||[]).length;
 const nextPage=/class="[^"]*\bnext\b[^"]*"/.test(html);
 const out={answerKind:'response',status:answer.status,urlClass,bodyBytes:html.length,candidateCount,nextPage};
 out.zeroResult=answer.status===403||answer.status===429?'unavailable':answer.status===200&&urlClass==='search'&&candidateCount===0&&!nextPage&&html.length>0?'complete_zero_result':'not_observed';
 return out;
}
const classifyFetch=url=>{url=String(url);return /\/tmdb\/\d+/.test(url)?'tmdb_import':/\/search\//.test(url)?'search':/boxd\.it\//.test(url)?'shortlink':/\/film\//.test(url)?'film':'other';};
const STOP=Symbol('composition_deadline');

// Composition of one Phase 1 run. Every dependency is injected; an incomplete composition refuses before the first effect.
// ONE deadline (`totalMs`) bounds every await of the composition (pin re-read, preflight, spacing, transport read, classification); its exhaustion is the typed stop `composition_deadline_exceeded` and nothing is sent after it.
// -> {ok:false, reason} | {ok:true, outcomes:[{tmdb, outcome, state?, reason?, stop?, evidence?, observation?, requests}], stopped:null|{tmdb, reason}, control:{tmdb, zeroResult, ...}}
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
 const endsAt=Date.now()+totalMs;
 // every await of the composition races the remaining budget; a late result of a lost race is dropped
 const within=async work=>{
  const remaining=endsAt-Date.now();
  if(remaining<=0)return STOP;
  let timer;
  try{return await Promise.race([Promise.resolve().then(work),new Promise(resolve=>{timer=setTimeout(()=>resolve(STOP),remaining);})]);}
  finally{clearTimeout(timer);}
 };
 const counts={total:0,search:0,shortlink:0,film:0,tmdb_import:0,other:0};
 const counted=async(...args)=>{counts.total++;counts[classifyFetch(args[0])]++;return fetchImpl(...args);};
 // read/classify only: allowImport is false and no recognizer is given, so no /tmdb/ request and no not_imported answer are reachable from this composition.
 const transport=createReverseTransport({authorized:true,allowImport:false,fetchImpl:counted,coordinator,env,knownLanding:deps.knownLanding,yieldToWatchlist});
 const outcomes=[];
 let stopped=null;
 let control=null;
 const halt=(tmdb,reason,entry)=>{stopped={tmdb,reason};outcomes.push({tmdb,...entry,reason,requests:{...counts}});};
 for(let index=0;index<REVERSE_PHASE1_IDS.length;index++){
  const tmdb=REVERSE_PHASE1_IDS[index];
  if(stopped){outcomes.push({tmdb,outcome:'not_attempted',reason:'after_stop'});continue;}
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
   // only an AFFIRMATIVE ineligibility (kind:'ineligible') leaves the set; an uncertain or stopped preflight is not an answer and halts
   let pre;try{pre=await within(()=>preflight(tmdb));}catch{pre={ok:false,kind:'uncertain',reason:'preflight_unavailable'};}
   if(pre===STOP){halt(tmdb,'composition_deadline_exceeded',{outcome:'not_attempted'});continue;}
   if(plain(pre)&&pre.ok===true){/* eligible */}
   else if(plain(pre)&&pre.kind==='ineligible'){outcomes.push({tmdb,outcome:'left_set',reason:typeof pre.reason==='string'?pre.reason:'ineligible',requests:{...counts}});continue;}
   else{halt(tmdb,'preflight_'+(plain(pre)&&pre.kind==='stop'?'stop':'uncertain')+(plain(pre)&&typeof pre.reason==='string'?':'+pre.reason:''),{outcome:'not_attempted'});continue;}
  }
  const before={...counts};
  let answer;
  try{answer=await within(()=>transport.readState({tmdb}));}catch{answer={kind:'failure',cause:'network'};}
  if(answer===STOP){halt(tmdb,'composition_deadline_exceeded',{outcome:'not_attempted'});continue;}
  let verdict;
  try{verdict=await within(()=>classifyReverseAnswer(answer,{tmdb,tools,now:iso(clock())}));}
  catch{verdict={state:'unresolved',reason:'classification_failed'};}
  if(verdict===STOP){halt(tmdb,'composition_deadline_exceeded',{outcome:'classified',state:'unresolved'});continue;}
  const observation=observe(answer);
  const entry={tmdb,outcome:'classified',state:verdict.state,reason:verdict.reason??null,stop:verdict.stop===true,
   requests:Object.fromEntries(Object.keys(counts).map(key=>[key,counts[key]-before[key]])),observation};
  // the verified relation facts and the proof digest, sanitized (no response text)
  if(verdict.state==='verified')entry.evidence={lid:verdict.lid,slug:verdict.slug,path:verdict.path,title:verdict.title,year:verdict.year,proofDigest:verdict.proofDigest,observedAt:verdict.observedAt};
  outcomes.push(entry);
  if(isControl)control={tmdb,zeroResult:observation.zeroResult,state:verdict.state,reason:verdict.reason??null,observation};
  // stop conditions of the runbook: a transport stop, or an unverified positive (the control id is expected to be unresolved: it only captures the zero-result shape read-only)
  if(verdict.stop===true||(!isControl&&verdict.state!=='verified'))stopped={tmdb,reason:verdict.reason??verdict.state};
 }
 return {ok:true,outcomes,stopped,control:control||{tmdb:REVERSE_PHASE1_CONTROL,zeroResult:'unavailable',state:null,reason:'control_not_attempted',observation:null},requests:{...counts}};
}
