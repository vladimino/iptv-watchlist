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
// Input: a JSON array of {slotKey, dueAt, ratings:{outcome, reason}, watchlist:{outcome, reason}} (ISO `dueAt`). The L0 export (read-only):
//   SELECT s.slot_key, s.due_at, s.ratings_outcome, s.watchlist_outcome,
//          (SELECT json_extract(payload_json,'$.reason') FROM letterboxd_slot_event e WHERE e.slot_key=s.slot_key AND e.type='ratings')   AS ratings_reason,
//          (SELECT json_extract(payload_json,'$.reason') FROM letterboxd_slot_event e WHERE e.slot_key=s.slot_key AND e.type='watchlist') AS watchlist_reason
//   FROM letterboxd_slot s ORDER BY s.due_at;
// (`--rows` accepts that flat shape too.) Usage: node scripts/letterboxd-resource-class-evidence-report.mjs [--enforcement-since ISO] [--format json|markdown] file
import fs from 'node:fs';
import {pathToFileURL} from 'node:url';

const GENUINE=new Set(['committed','no_change']);
const CONTRARY_REASONS=/^(challenge|http_403|http_429|forbidden|rate_limited|upstream_blocked)/;
const text=value=>typeof value==='string'?value:'';
export function normalizeRow(row){
 const ratings=row.ratings||{outcome:row.ratings_outcome,reason:row.ratings_reason},watchlist=row.watchlist||{outcome:row.watchlist_outcome,reason:row.watchlist_reason};
 return {slotKey:text(row.slotKey||row.slot_key),dueAt:text(row.dueAt||row.due_at),ratings:{outcome:text(ratings?.outcome),reason:text(ratings?.reason)},watchlist:{outcome:text(watchlist?.outcome),reason:text(watchlist?.reason)}};
}
export const diaryChallenged=row=>row.ratings.outcome==='blocked'&&/^challenge/.test(row.ratings.reason);
// One challenged slot: observed | contrary | unknown (E2).
export function classifySlot(row){
 const {outcome,reason}=row.watchlist;
 if(GENUINE.has(outcome)&&reason!=='upstream_cooldown')return 'observed';
 if(reason==='upstream_cooldown')return 'unknown';
 if(outcome==='blocked'||(outcome==='rate_limited'&&reason!=='upstream_cooldown')||CONTRARY_REASONS.test(reason))return 'contrary';
 return 'unknown';
}
export function evaluate(rawRows,{enforcementSince=null}={}){
 const since=enforcementSince?Date.parse(enforcementSince):null;
 const rows=rawRows.map(normalizeRow).filter(row=>row.slotKey);
 const challenged=rows.filter(diaryChallenged);
 const slots=challenged.map(row=>({slotKey:row.slotKey,dueAt:row.dueAt,verdict:classifySlot(row),preEnforcement:since===null||(Date.parse(row.dueAt)<since)}));
 const count=verdict=>slots.filter(slot=>slot.verdict===verdict).length;
 const e1=slots.filter(slot=>slot.verdict==='observed'&&slot.preEnforcement);
 const e2={observed:count('observed'),contrary:count('contrary'),unknown:count('unknown')};
 const status=rows.length===0||challenged.length===0?'no_evidence':e2.contrary>0?'contrary':e2.unknown>0?'insufficient':e1.length===0?'insufficient':'supports';
 const reasons=[];
 if(!rows.length)reasons.push('no_slot_rows');else if(!challenged.length)reasons.push('no_diary_challenge_slot');
 if(e1.length===0&&challenged.length)reasons.push('e1_unreachable_option_b_stays_inert');
 if(e2.unknown>0)reasons.push('unknown_slots_are_not_absence_of_contrary_evidence');
 if(e2.contrary>0)reasons.push('contrary_evidence_revokes_the_switch');
 return {slotsRead:rows.length,diaryChallengeSlots:challenged.length,e1:{divergentSlots:e1.length,slots:e1.map(slot=>slot.slotKey)},e2,coverageComplete:challenged.length>0&&e2.unknown===0,status,reasons,slots,
  label:'hypothetical',history:'pre-enforcement slot history; not the current policy and not proof of resource independence',decisionOwner:'owner',activation:false};
}
export function markdown(report){
 const out=['## Letterboxd resource-class evidence (passive, ADR 0260)','',`Slots read ${report.slotsRead}; Diary challenge slots ${report.diaryChallengeSlots}. Status: **${report.status}**. Activation: false (owner decision).`,'',
  `E1 divergent slots (pre-enforcement): ${report.e1.divergentSlots}. E2: observed ${report.e2.observed}, contrary ${report.e2.contrary}, unknown ${report.e2.unknown}; coverage complete: ${report.coverageComplete}.`,''];
 if(report.reasons.length)out.push('Reasons: '+report.reasons.join(', ')+'.','');
 out.push('| Slot | Verdict | Pre-enforcement |','| --- | --- | --- |',...report.slots.map(slot=>`| ${slot.slotKey} | ${slot.verdict} | ${slot.preEnforcement} |`),'',`Label: ${report.label}. ${report.history}.`);
 return out.join('\n')+'\n';
}
export function parseArgs(argv){
 const args=argv.slice(2);let format='markdown',enforcementSince=null,file=null;
 for(let i=0;i<args.length;i++){
  if(args[i]==='--format'){const v=args[++i];if(v!=='json'&&v!=='markdown')throw new Error('usage');format=v;}
  else if(args[i]==='--enforcement-since'){const v=args[++i];if(!Number.isFinite(Date.parse(v||'')))throw new Error('usage');enforcementSince=v;}
  else if(args[i].startsWith('--')||file)throw new Error('usage');else file=args[i];
 }
 if(!file)throw new Error('usage');
 return {format,enforcementSince,file};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 let parsed;
 try{parsed=parseArgs(process.argv);}catch{process.stderr.write('usage: letterboxd-resource-class-evidence-report.mjs [--enforcement-since ISO] [--format json|markdown] file\n');process.exit(2);}
 const input=JSON.parse(fs.readFileSync(parsed.file,'utf8'));
 const report=evaluate(Array.isArray(input)?input:input.rows||input.results||[],{enforcementSince:parsed.enforcementSince});
 process.stdout.write(parsed.format==='json'?JSON.stringify(report,null,1)+'\n':markdown(report));
}
