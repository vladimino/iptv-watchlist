// ADR 0232 decision 6, AIR-743 (S13). The serving readout of GET /api/watchlist: the acknowledgement receipts that are NOT success, typed and bound to their exact occurrence.
// Read-only. It writes nothing, starts nothing and calls nothing external; the settling writer is `watchlist-discovery-settle.js` under the Discovery lease.
// Three outcomes of the whole readout, never conflated:
//   {ok:true, present:false}    every acknowledgement object is absent (capability not installed): inert, the route adds nothing;
//   {ok:false, reason}          a partial schema, an unreadable catalogue or a failed read: UNKNOWN, never absence and never success;
//   {ok:true, present:true, …}  the pending and failed receipts of the current members, at most `limit`, through the `(state, due_at)` index.
// A member without an entry here is NOT reported as success: the readout lists what is unfinished, and `complete` is false when the page overflowed or the
// acknowledgement materialization is behind the Watchlist (a change may exist that no receipt records yet). Success stays the film's own visible showings and metadata.
// The clock is `closed_at` of the receipt's slot (the stored value, else the live slot row); `committed_at` is reported as a diagnostic only. The ceiling breach is
// derived here exactly as the settler derives it, so a receipt the settler has not revisited since the ceiling passed is already visible as a breach.

import {readHandoffSummary} from './watchlist-discovery-ack.js';
import {SETTLE_CEILING_MS} from './watchlist-discovery-settle.js';
import {refusalFamilyStatus} from './identity-evidence-refusal.js';
import {readClaimLedgerLookup} from './claim-ledger-veto.js';

export const SERVING_LIMIT=200;
// Typed refusal lookups per request: each is one indexed reduction of the identity-evidence ledger. A receipt beyond the cap keeps its stored reason with `identityEvidence: 'not_checked'`.
export const REFUSAL_LOOKUPS=20;
export const SERVING_STATES=Object.freeze(['pending','breach','failed']);

const database=source=>source&&typeof source.prepare==='function'?source:(source?.DB&&typeof source.DB.prepare==='function'?source.DB:null);
const ROWS="SELECT a.snapshot_id AS snapshot_id, a.kind AS kind, a.lid AS lid, a.watchlist_version AS version, a.slot_key AS slot_key, a.committed_at AS committed_at, a.closed_at AS ack_closed_at, a.slot_status AS ack_slot_status, a.identity AS identity, a.programme_generation AS programme, a.state AS state, a.due_at AS due_at, a.reason AS reason, a.breach AS breach, a.metadata_state AS metadata_state, a.serving_state AS serving_state, a.revision AS revision, s.closed_at AS slot_closed_at, s.status AS slot_status FROM watchlist_discovery_ack a INDEXED BY watchlist_discovery_ack_due LEFT JOIN letterboxd_slot s ON s.slot_key=a.slot_key WHERE a.state IN ('pending','failed') ORDER BY a.state, a.due_at, a.watchlist_version, a.kind, a.lid LIMIT ?";
const CLOSED=new Set(['finished','error','interrupted','skipped_missed']);

// Pure. One receipt as the readout reports it. `success` is always false: a settled or cancelled receipt is never read here.
export function servingOutcome(row,{programmeGeneration=null,now=Date.now()}={}){
 const closedAt=row.ack_closed_at||row.slot_closed_at||null;
 const slotStatus=(row.ack_closed_at?row.ack_slot_status:row.slot_status||row.ack_slot_status)||null;
 const slot=!closedAt?'open':slotStatus==='finished'?'finished':CLOSED.has(slotStatus)?'failed':'unknown';
 const closedMs=closedAt?Date.parse(closedAt):NaN;
 const breach=row.breach||(row.state==='pending'&&Number.isFinite(closedMs)&&now-closedMs>SETTLE_CEILING_MS?'ceiling':null);
 const generation=typeof programmeGeneration!=='string'||!programmeGeneration?'unknown':row.programme===programmeGeneration?'current':'earlier';
 return {
  occurrence:{snapshotId:row.snapshot_id,kind:row.kind,lid:row.lid,version:Number(row.version)},
  clock:{source:'slot_closed_at',slotKey:row.slot_key??null,closedAt,slot,slotStatus,committedAt:row.committed_at??null,ceilingAt:Number.isFinite(closedMs)?new Date(closedMs+SETTLE_CEILING_MS).toISOString():null},
  programmeGeneration:row.programme,generation,
  state:row.state==='failed'?'failed':breach?'breach':'pending',
  reason:row.reason??null,breach:breach??null,
  identity:row.identity??null,metadataState:row.metadata_state??'unknown',servingState:row.serving_state??'unknown',
  dueAt:row.due_at??null,revision:Number(row.revision),success:false,
 };
}

// The typed refusal state of a lid's identity proposition through the ADR 0241 ledger reduction and the same family status the refusal writer checks: 'recorded' | 'none_recorded' |
// 'unavailable' (family not installed) | 'conflict' (the withdrawal walk does not settle) | 'unknown' (a damaged schema). Read-only; the family status is read once per readout.
export function ledgerRefusalOf(source){
 let family=null;
 return async lid=>{
  if(family===null){try{family=await refusalFamilyStatus(source);}catch{family='damaged';}}
  if(family==='ledger_absent'||family==='refusal_family_not_installed')return 'unavailable';
  if(family!=='ready')return 'unknown';
  const read=await readClaimLedgerLookup(database(source),{scheme:'letterboxd_lid',id:String(lid)});
  return read.unresolved?'conflict':read.observations.length?'recorded':'none_recorded';
 };
}

// `refusalOf(lid)` answers one of those states; the default is `ledgerRefusalOf(source)`.
// A recorded in-force refusal (a TV, video, adult or import-refused policy answer) turns the silent `identity_unresolved` into `identity_refused`: still pending, never success,
// absence or a terminal failure, and it keeps its ceiling breach. A refusal is evidence, not proof of absence (ADR 0241 decision 6).
export async function readServingReadout(source,{memberLids=[],programmeGeneration=null,now=Date.now(),refusalOf=ledgerRefusalOf(source),limit=SERVING_LIMIT}={}){
 const summary=await readHandoffSummary(source);
 if(!summary.ok)return {ok:false,reason:summary.reason||'unavailable'};
 if(!summary.present)return {ok:true,present:false};
 const db=database(source);
 const cap=Math.max(1,Math.min(SERVING_LIMIT,Number(limit)||SERVING_LIMIT));
 let rows;
 try{rows=(await db.prepare(ROWS).bind(cap+1).all())?.results??[];}catch{return {ok:false,reason:'unavailable'};}
 const overflow=rows.length>cap;
 const members=new Set(memberLids.map(String));
 const latest=new Map();
 let superseded=0,removals=0,outside=0;
 for(const row of rows.slice(0,cap)){
  if(row.kind==='removed'){removals++;continue;}
  if(!members.has(String(row.lid))){outside++;continue;}
  const held=latest.get(row.lid);
  if(held&&Number(held.version)>=Number(row.version)){superseded++;continue;}
  if(held)superseded++;
  latest.set(row.lid,row);
 }
 const films={};
 let lookups=0;
 for(const [lid,row] of latest){
  const outcome=servingOutcome(row,{programmeGeneration,now});
  if(outcome.reason==='identity_unresolved'&&outcome.state!=='failed'){
   if(typeof refusalOf!=='function')outcome.identityEvidence='not_checked';
   else if(lookups>=REFUSAL_LOOKUPS)outcome.identityEvidence='not_checked';
   else{
    lookups++;
    let answer;
    try{answer=await refusalOf(lid);}catch{answer='unknown';}
    outcome.identityEvidence=['recorded','none_recorded','unavailable','conflict'].includes(answer)?answer:'unknown';
    if(answer==='recorded'){outcome.storedReason=outcome.reason;outcome.reason='identity_refused';}
   }
  }
  films[lid]=outcome;
 }
 const behind=summary.baseline!=='installed'||summary.sourceAhead===true||summary.pendingHandoff===true;
 const counts={pending:0,breach:0,failed:0};
 for(const outcome of Object.values(films))counts[outcome.state]++;
 return {ok:true,present:true,complete:!overflow&&!behind,overflow,behind,capture:summary.capture,watermark:summary.watermark,current:summary.current,programmeGeneration:typeof programmeGeneration==='string'?programmeGeneration:null,counts,superseded,removals,outside,films};
}
