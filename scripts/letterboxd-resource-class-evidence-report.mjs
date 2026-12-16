#!/usr/bin/env node
// PASSIVE evidence report for ADR 0260 (AIR-951), decision 9: classifies the stored Letterboxd Sync slot history into the two facts the owner's switch-on needs. It reads one JSON file that an
// authorized L0 read exported (see the query below); it makes no network call, reads no database, writes nothing but stdout, and changes no mode, switch or cooldown. It never says "enable":
// the thresholds are the owner's acceptance, so the output is a `status` for the owner to read, and `activation` is always false.
//
//   E1 (directional divergence): a slot whose Diary (ratings) outcome is `blocked` with a `challenge` reason AND whose Watchlist outcome is a GENUINE `committed` / `no_change` that is not an
//      `upstream_cooldown` skip, taken from PRE-ENFORCEMENT history (slots due before the enforcing mode row, or all of them when none is given). History is not the current policy.
//   E2 (per-slot coverage): every slot with a Diary challenge is `observed` (genuine Watchlist success), `contrary` (the Watchlist was itself blocked/limited by the upstream: challenge, http_403,
//      http_429, rate_limited without upstream_cooldown) or `unknown` (a cooldown skip, a missing/partial/unrecognised Watchlist outcome). `unknown` NEVER counts as the absence of contrary evidence:
//      one unknown slot makes the coverage incomplete and the status `insufficient`; any `contrary` slot makes it `contrary` (the revocation condition of the ADR).
//
// Input: ONE JSON object from an authorized L0 read, never a bare array (an unbounded export cannot be told from a truncated one):
//   {window:{from,to}, source:{description, exportedAt}, modeHistory:[{mode, from}], rows:[{slotKey, dueAt, ratings:{outcome,reason}, watchlist:{outcome,reason}, receipt?:{slotKey, eventOutcome, successAt, snapshotVersion?}, evidence?:{plainHeaderChallenge, effectiveClass, retryAfter}, actual?:{scope,reason,setBy,untilAt}}]}
// The window is explicit and dated. Every slot the cadence (04:30, 10:30, 16:30, 22:30 Europe/Madrid) puts in it must be present exactly once, with the expected key and due time; a missing,
// duplicate, malformed or truncated row, a missing source/exportedAt, or a mode history that does not cover the window makes the coverage incomplete and the status `insufficient`
// (never `supports`). "Pre-enforcement" is derived from the mode history (the mode in force at the due time is not `enforce`), never assumed. A genuine Watchlist outcome (`committed` /
// `no_change`) counts only with its receipt (`receipt`: the slot key, the slot Event outcome, the snapshot version for a commit and the last success inside [due, next due) and not after the export) and an empty reason; otherwise the slot is `unknown`.
// A Diary outcome that is missing, unfinished or unrecognised is an explicit `unknown` slot. The hypothetical class comes from the decision-5 facts of the slot (`evidence`); without them it is `unknown`. `actual` is the cooldown fact the slot really
// produced (read from the cooldown rows/writers); a slot without it reports `actual: unknown` next to the hypothetical classification, which is always labelled hypothetical.
// The L0 export (read-only): see docs/runbooks/letterboxd-sync.md (slot rows + their ratings/watchlist events + the mode history of upstream_coordination evidence).
// Usage: node scripts/letterboxd-resource-class-evidence-report.mjs [--format json|markdown] file
import fs from 'node:fs';
import {pathToFileURL} from 'node:url';

const GENUINE=new Set(['committed','no_change']);
const text=value=>typeof value==='string'?value:'';
export function normalizeRow(row){
 const ratings=row.ratings||{outcome:row.ratings_outcome,reason:row.ratings_reason},watchlist=row.watchlist||{outcome:row.watchlist_outcome,reason:row.watchlist_reason};
 return {slotKey:text(row.slotKey||row.slot_key),dueAt:text(row.dueAt||row.due_at),ratings:{outcome:text(ratings?.outcome),reason:text(ratings?.reason)},watchlist:{outcome:text(watchlist?.outcome),reason:text(watchlist?.reason)}};
}
// healthy (a completed Diary run), challenge, other (a known non-challenge outcome) or unknown (missing, unfinished or unrecognised).
export function diaryKind(row){
 const {outcome,reason}=row.ratings;
 if(outcome==='finished'&&reason==='')return 'healthy';
 if(outcome==='blocked'&&/^challenge/.test(reason))return 'challenge';
 if(outcome==='blocked'&&/^(http_403|upstream_blocked)/.test(reason))return 'other';
 if(outcome==='rate_limited'&&/^http_429/.test(reason))return 'other';
 return 'unknown';
}
export const diaryChallenged=row=>row.ratings.outcome==='blocked'&&/^challenge/.test(row.ratings.reason);
// One challenged slot: observed | contrary | unknown (E2).
// Contrary Watchlist evidence is a CLOSED outcome/reason pair of the actual Watchlist phase: rate_limited/http_429, unavailable/challenge, unavailable/http_403. Any other pair (a missing reason, an
// interrupted or missing outcome with a stale reason, a cooldown skip) is `unknown`; a further historical pair is added only once verified, never inferred from a reason prefix.
const CONTRARY_PAIRS=new Set(['rate_limited/http_429','unavailable/challenge','unavailable/http_403']);
export function classifySlot(row){
 const {outcome,reason}=row.watchlist;
 if(GENUINE.has(outcome)&&reason==='')return 'observed';
 if(CONTRARY_PAIRS.has(outcome+'/'+reason))return 'contrary';
 return 'unknown';
}
const SLOT_KEY=/^\d{4}-\d{2}-\d{2}T\d{4}$/;
const SLOT_HOURS=new Set([4,10,16,22]);
const parts=ms=>Object.fromEntries(new Intl.DateTimeFormat('en-GB',{timeZone:'Europe/Madrid',hourCycle:'h23',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'}).formatToParts(ms).map(p=>[p.type,p.value]));
// The slots the cadence puts in [from, to): {slotKey, dueAt}.
export function expectedSlots(from,to){
 const out=[];
 for(let t=Math.ceil(from/1800000)*1800000;t<to;t+=1800000){
  const p=parts(t);
  if(Number(p.minute)===30&&SLOT_HOURS.has(Number(p.hour)))out.push({slotKey:`${p.year}-${p.month}-${p.day}T${p.hour}${p.minute}`,dueAt:new Date(t).toISOString()});
 }
 return out;
}
const iso=value=>typeof value==='string'&&Number.isFinite(Date.parse(value));
function modeAt(history,ms){let mode=null;for(const entry of history)if(Date.parse(entry.from)<=ms)mode=entry.mode;return mode;}
export function evaluate(input){
 const gaps=[];
 const note=gap=>{if(!gaps.includes(gap))gaps.push(gap);};
 const body=input&&typeof input==='object'&&!Array.isArray(input)?input:{};
 if(body!==input)note('input_is_not_an_object_with_window_and_rows');
 const from=Date.parse(body.window?.from||''),to=Date.parse(body.window?.to||'');
 const windowOk=Number.isFinite(from)&&Number.isFinite(to)&&to>from;
 if(!windowOk)note('window_missing_or_invalid');
 if(!(typeof body.source?.description==='string'&&body.source.description&&iso(body.source?.exportedAt)))note('source_or_export_time_missing');
 const history=Array.isArray(body.modeHistory)?body.modeHistory.filter(e=>e&&['off','observe','enforce'].includes(e.mode)&&iso(e.from)).sort((x,y)=>Date.parse(x.from)-Date.parse(y.from)):[];
 const historyOk=Array.isArray(body.modeHistory)&&history.length>0&&history.length===body.modeHistory.length&&windowOk&&Date.parse(history[0].from)<=from;
 if(!historyOk)note('mode_history_missing_or_does_not_cover_the_window');
 if(new Set(history.map(e=>Date.parse(e.from))).size!==history.length)note('mode_history_conflict');
 if(windowOk&&iso(body.source?.exportedAt)&&Date.parse(body.source.exportedAt)<to)note('export_precedes_window_end');
 const rawRows=Array.isArray(body.rows)?body.rows:[];
 if(!Array.isArray(body.rows))note('rows_missing');
 const expected=windowOk?expectedSlots(from,to):[];
 const byKey=new Map();
 for(const raw of rawRows){
  if(!raw||typeof raw!=='object'){note('malformed_row');continue;}
  const row=normalizeRow(raw);
  if(!SLOT_KEY.test(row.slotKey)||!iso(row.dueAt)){note('malformed_row');continue;}
  if(byKey.has(row.slotKey)){note('duplicate_slot_key');byKey.get(row.slotKey).duplicate=true;continue;}
  byKey.set(row.slotKey,{row,receipt:raw.receipt&&typeof raw.receipt==='object'?raw.receipt:null,evidence:raw.evidence&&typeof raw.evidence==='object'?raw.evidence:null,actual:raw.actual&&typeof raw.actual==='object'?raw.actual:null,duplicate:false});
 }
 const known=new Set(expected.map(slot=>slot.slotKey));
 for(const key of byKey.keys())if(windowOk&&!known.has(key))note('row_outside_the_expected_cadence_or_window');
 const missing=expected.filter(slot=>!byKey.has(slot.slotKey));
 if(missing.length)note('missing_expected_slots');
 const slots=[];
 for(const slot of expected){
  const entry=byKey.get(slot.slotKey);
  if(!entry)continue;
  const {row}=entry;
  if(Date.parse(row.dueAt)!==Date.parse(slot.dueAt)){note('slot_due_time_mismatch');continue;}
  if(entry.duplicate)continue;
  const diary=diaryKind(row);
  const mode=historyOk?modeAt(history,Date.parse(slot.dueAt)):null;
  // The Watchlist phase of EVERY expected slot must be a completed, recognised outcome. A genuine one is bound to ITS slot: the receipt names the slot, repeats the Event outcome, and its success time lies in
  // [due, next due) and not after the export. A skipped, interrupted, deferred, missing or unrecognised phase is `unknown`, never absence of contrary evidence.
  const nextDue=Date.parse(expected[expected.indexOf(slot)+1]?.dueAt||'')||Date.parse(slot.dueAt)+21600000;
  const r=entry.receipt;
  const genuine=GENUINE.has(row.watchlist.outcome)&&row.watchlist.reason===''&&r&&r.slotKey===slot.slotKey&&r.eventOutcome===row.watchlist.outcome&&iso(r.successAt)&&Date.parse(r.successAt)>=Date.parse(slot.dueAt)&&Date.parse(r.successAt)<nextDue&&(!iso(body.source?.exportedAt)||Date.parse(r.successAt)<=Date.parse(body.source.exportedAt))&&(row.watchlist.outcome!=='committed'||Number.isInteger(r.snapshotVersion));
  const contrary=!GENUINE.has(row.watchlist.outcome)&&classifySlot(row)==='contrary';
  const watchlist=genuine?'genuine':contrary?'contrary':'unknown';
  if(diary!=='challenge'&&diary!=='unknown'&&watchlist!=='unknown')continue; // a documented completed non-challenge slot with a known Watchlist phase: not applicable to E1/E2
  let verdict=diary==='unknown'||watchlist==='unknown'?'unknown':watchlist==='genuine'?'observed':'contrary';
  const ev=entry.evidence;
  const hypothetical=!ev?'unknown':(ev.plainHeaderChallenge===true&&ev.effectiveClass==='letterboxd:diary'&&ev.retryAfter===false)?'diary_class_row':'general_row';
  slots.push({slotKey:slot.slotKey,dueAt:slot.dueAt,verdict,mode,preEnforcement:mode!==null&&mode!=='enforce',hypothetical,actual:entry.actual?{scope:text(entry.actual.scope),reason:text(entry.actual.reason),setBy:text(entry.actual.setBy),untilAt:text(entry.actual.untilAt)}:'unknown'});
 }
 const count=verdict=>slots.filter(slot=>slot.verdict===verdict).length;
 const e1=slots.filter(slot=>slot.verdict==='observed'&&slot.preEnforcement&&slot.hypothetical==='diary_class_row');
 const e2={observed:count('observed'),contrary:count('contrary'),unknown:count('unknown')};
 const coverageComplete=gaps.length===0&&expected.length>0&&e2.unknown===0;
 const status=slots.length===0&&gaps.length===0?'no_evidence':e2.contrary>0?'contrary':!coverageComplete||e2.unknown>0||e1.length===0?'insufficient':'supports';
 const reasons=[...gaps];
 if(windowOk&&!expected.length)reasons.push('window_holds_no_slot');
 if(coverageComplete&&slots.length===0)reasons.push('no_diary_challenge_slot');
 if(coverageComplete&&slots.length&&e1.length===0)reasons.push('e1_unreachable_option_b_stays_inert');
 if(e2.unknown>0)reasons.push('unknown_slots_are_not_absence_of_contrary_evidence');
 if(e2.contrary>0)reasons.push('contrary_evidence_revokes_the_switch');
 return {window:windowOk?{from:new Date(from).toISOString(),to:new Date(to).toISOString()}:null,source:body.source?.description||null,exportedAt:body.source?.exportedAt||null,expectedSlots:expected.length,slotsRead:byKey.size,missingSlots:missing.map(slot=>slot.slotKey),
  diaryChallengeSlots:slots.length,e1:{divergentSlots:e1.length,slots:e1.map(slot=>slot.slotKey)},e2,coverageComplete,status,reasons,slots,
  label:'hypothetical',history:'pre-enforcement slot history; not the current policy and not proof of resource independence',decisionOwner:'owner',activation:false};
}
export function markdown(report){
 const out=['## Letterboxd resource-class evidence (passive, ADR 0260)','',`Window ${report.window?report.window.from+' .. '+report.window.to:'unknown'}; source ${report.source||'unknown'}; slots read ${report.slotsRead} of ${report.expectedSlots} expected; Diary challenge slots ${report.diaryChallengeSlots}. Status: **${report.status}**. Activation: false (owner decision).`,'',
  `E1 divergent slots (pre-enforcement): ${report.e1.divergentSlots}. E2: observed ${report.e2.observed}, contrary ${report.e2.contrary}, unknown ${report.e2.unknown}; coverage complete: ${report.coverageComplete}.`,''];
 if(report.reasons.length)out.push('Reasons: '+report.reasons.join(', ')+'.','');
 out.push('| Slot | Verdict | Hypothetical class | Mode | Pre-enforcement | Actual |','| --- | --- | --- | --- | --- | --- |',...report.slots.map(slot=>`| ${slot.slotKey} | ${slot.verdict} | ${slot.hypothetical} | ${slot.mode??'unknown'} | ${slot.preEnforcement} | ${slot.actual==='unknown'?'unknown':slot.actual.scope+' '+slot.actual.reason} |`),'',`Label: ${report.label}. ${report.history}.`);
 return out.join('\n')+'\n';
}
export function parseArgs(argv){
 const args=argv.slice(2);let format='markdown',file=null;
 for(let i=0;i<args.length;i++){
  if(args[i]==='--format'){const v=args[++i];if(v!=='json'&&v!=='markdown')throw new Error('usage');format=v;}
  else if(args[i].startsWith('--')||file)throw new Error('usage');else file=args[i];
 }
 if(!file)throw new Error('usage');
 return {format,file};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 let parsed;
 try{parsed=parseArgs(process.argv);}catch{process.stderr.write('usage: letterboxd-resource-class-evidence-report.mjs [--format json|markdown] file\n');process.exit(2);}
 let input;
 try{input=JSON.parse(fs.readFileSync(parsed.file,'utf8'));}catch{input=null;}
 const report=evaluate(input);
 process.stdout.write(parsed.format==='json'?JSON.stringify(report,null,1)+'\n':markdown(report));
}
