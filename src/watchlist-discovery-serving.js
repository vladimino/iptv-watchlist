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
const ROWS="SELECT a.snapshot_id AS snapshot_id, a.kind AS kind, a.lid AS lid, a.watchlist_version AS version, a.slot_key AS slot_key, a.committed_at AS committed_at, a.closed_at AS ack_closed_at, a.slot_status AS ack_slot_status, a.identity AS identity, a.programme_generation AS programme, a.state AS state, a.due_at AS due_at, a.reason AS reason, a.breach AS breach, a.metadata_state AS metadata_state, a.serving_state AS serving_state, a.revision AS revision, s.slot_key AS slot_found, s.closed_at AS slot_closed_at, s.status AS slot_status FROM watchlist_discovery_ack a INDEXED BY watchlist_discovery_ack_due LEFT JOIN letterboxd_slot s ON s.slot_key=a.slot_key WHERE a.state IN ('pending','failed') ORDER BY a.state, a.due_at, a.watchlist_version, a.kind, a.lid LIMIT ?";
const CLOSED=new Set(['finished','error','interrupted','skipped_missed']);

const ISO=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const OPEN=new Set(['claimed','running']);
const validTime=value=>typeof value==='string'&&ISO.test(value)&&Number.isFinite(Date.parse(value));
// The clock is claimed only from a valid `closed_at`. Without one, `open` needs the live slot row in a non-terminal status; a missing slot row is `missing`, and a terminal or
// unknown status without a valid time is `unknown`. Neither is proof of an open slot, so neither starts or stops the ceiling.
function clockOf(row){
 const stored=row.ack_closed_at??null,live=row.slot_closed_at??null;
 const raw=stored??live;
 const status=(stored!==null?row.ack_slot_status:row.slot_status??row.ack_slot_status)??null;
 if(raw!==null){
  if(!validTime(raw))return {closedAt:null,slot:'invalid',slotStatus:status};
  return {closedAt:raw,slot:status==='finished'?'finished':CLOSED.has(status)?'failed':'unknown',slotStatus:status};
 }
 if(row.slot_found===null||row.slot_found===undefined)return {closedAt:null,slot:'missing',slotStatus:status};
 return {closedAt:null,slot:OPEN.has(row.slot_status)?'open':'unknown',slotStatus:status};
}

// Pure. One receipt as the readout reports it. `success` is always false: a settled or cancelled receipt is never read here.
export function servingOutcome(row,{programmeGeneration=null,now=Date.now()}={}){
 const clock=clockOf(row);
 const closedMs=clock.closedAt?Date.parse(clock.closedAt):NaN;
 const breach=row.breach||(row.state==='pending'&&Number.isFinite(closedMs)&&now-closedMs>SETTLE_CEILING_MS?'ceiling':null);
 const generation=typeof programmeGeneration!=='string'||!programmeGeneration?'unknown':row.programme===programmeGeneration?'current':'earlier';
 return {
  occurrence:{snapshotId:row.snapshot_id,kind:row.kind,lid:row.lid,version:Number(row.version)},
  clock:{source:'slot_closed_at',slotKey:row.slot_key??null,closedAt:clock.closedAt,slot:clock.slot,slotStatus:clock.slotStatus,committedAt:row.committed_at??null,ceilingAt:Number.isFinite(closedMs)?new Date(closedMs+SETTLE_CEILING_MS).toISOString():null},
  programmeGeneration:row.programme,generation,
  state:row.state==='failed'?'failed':breach?'breach':'pending',
  reason:row.reason??null,breach:breach??null,
  identity:row.identity??null,metadataState:row.metadata_state??'unknown',servingState:row.serving_state??'unknown',
  dueAt:row.due_at??null,revision:Number(row.revision),success:false,
 };
}

// A receipt row the readout can stand on: its key, version, state, pin and revision are typed. Anything else is a malformed read, never an empty or partial success.
const STATES=new Set(['pending','failed']);
export function wellFormedReceipt(row){
 return !!row&&typeof row==='object'&&typeof row.snapshot_id==='string'&&row.snapshot_id!==''&&(row.kind==='added'||row.kind==='removed')&&typeof row.lid==='string'&&row.lid!==''
  &&Number.isInteger(Number(row.version))&&Number(row.version)>=1&&STATES.has(row.state)&&typeof row.programme==='string'&&row.programme!==''&&Number.isInteger(Number(row.revision))&&Number(row.revision)>=1
  &&typeof row.slot_key==='string'&&(row.state!=='pending'||validTime(row.due_at));
}

// The settler's occurrence rule (`occurrenceOf` in watchlist-discovery-settle.js, OCCURRENCE_LIVE in the receipt writer), for every candidate in ONE set-based statement: a later
// receipt of the same lid in ANY state, or a later Watchlist change of the lid, supersedes the occurrence; otherwise it is live only while the lid is a member of the pinned snapshot.
// Every probe is addressed by the candidate's lid through the staged lid-leading indexes (migrations/staged/watchlist-discovery-receipts.sql): a later receipt is one seek above the
// candidate's version, a later change walks only that lid's own changes, membership is the member primary key. Other films' history is never read. Without both indexes the readout
// is `liveness_index_absent`, never a scan. tests/staged-watchlist-discovery-receipts.mjs pins this plan and its physical work.
export const LIVENESS_INDEXES=Object.freeze({watchlist_discovery_ack_lid:'watchlist_discovery_ack',watchlist_change_lid:'watchlist_change'});
const LIVENESS_CATALOGUE="SELECT name, tbl_name FROM sqlite_master WHERE type='index' AND name IN ('watchlist_discovery_ack_lid','watchlist_change_lid')";
export const LIVENESS="WITH c(lid,version) AS (SELECT json_extract(value,'$.lid'), CAST(json_extract(value,'$.version') AS INTEGER) FROM json_each(?)), pin(ok) AS (SELECT EXISTS (SELECT 1 FROM watchlist_snapshot WHERE snapshot_id=? AND version=?)) SELECT c.lid AS lid, c.version AS version, (EXISTS (SELECT 1 FROM watchlist_discovery_ack a INDEXED BY watchlist_discovery_ack_lid WHERE a.lid=c.lid AND a.watchlist_version>c.version) OR EXISTS (SELECT 1 FROM watchlist_change w INDEXED BY watchlist_change_lid JOIN watchlist_snapshot s ON s.snapshot_id=w.snapshot_id WHERE w.lid=c.lid AND s.version>c.version)) AS later, (pin.ok=1 AND m.lid IS NOT NULL) AS member FROM c CROSS JOIN pin LEFT JOIN watchlist_member m ON m.snapshot_id=? AND m.lid=c.lid";

export function livenessIndexes(out){
 if(!out||!Array.isArray(out.results))return null;
 const found=new Map(out.results.map(row=>[row?.name,row?.tbl_name]));
 return Object.entries(LIVENESS_INDEXES).every(([name,table])=>found.get(name)===table)&&found.size===out.results.length;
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
// Exactly one row per expected (lid, version), each with a 0/1 `later` and `member`. Anything absent, duplicated, foreign or malformed is null: the caller reports `malformed_read`.
const flag=value=>typeof value==='bigint'?Number(value):value;
export function liveness(candidates,out){
 if(!out||!Array.isArray(out.results))return null;
 const expected=new Set(candidates.map(row=>row.lid+'\u0000'+Number(row.version)));
 if(expected.size!==candidates.length||out.results.length!==expected.size)return null;
 const live=new Map();
 for(const item of out.results){
  if(!item||typeof item!=='object'||typeof item.lid!=='string')return null;
  const version=flag(item.version),later=flag(item.later),member=flag(item.member);
  if(!Number.isInteger(version)||(later!==0&&later!==1)||(member!==0&&member!==1))return null;
  const key=item.lid+'\u0000'+version;
  if(!expected.has(key)||live.has(key))return null;
  live.set(key,later===0&&member===1);
 }
 return live;
}

// `snapshot` is the Watchlist snapshot the response was composed from ({version, snapshotId}); membership, liveness and completeness are bound to it. Without a provable pin
// nothing is attached. A promotion during the read (the current pointer is re-read last) leaves the readout `moved`, incomplete and unattached.
export async function readServingReadout(source,{memberLids=[],snapshot=null,programmeGeneration=null,now=Date.now(),refusalOf=ledgerRefusalOf(source),limit=SERVING_LIMIT}={}){
 const summary=await readHandoffSummary(source);
 if(!summary.ok)return {ok:false,reason:summary.reason||'unavailable'};
 if(!summary.present)return {ok:true,present:false};
 const pinVersion=Number(snapshot?.version);
 if(!Number.isInteger(pinVersion)||typeof snapshot?.snapshotId!=='string'||!snapshot.snapshotId)return {ok:false,reason:'snapshot_unpinned'};
 if(summary.watermark!==null&&summary.watermark>summary.current)return {ok:false,reason:'watermark_ahead'};
 const base={capture:summary.capture,watermark:summary.watermark,current:summary.current,snapshotVersion:pinVersion,programmeGeneration:typeof programmeGeneration==='string'?programmeGeneration:null};
 const moved=()=>({ok:true,present:true,complete:false,moved:true,overflow:false,behind:false,...base,counts:{pending:0,breach:0,failed:0},superseded:0,removals:0,outside:0,films:{}});
 if(summary.current!==pinVersion)return moved();
 const db=database(source);
 const cap=Math.max(1,Math.min(SERVING_LIMIT,Number(limit)||SERVING_LIMIT));
 let rows;
 try{
  const out=await db.prepare(ROWS).bind(cap+1).all();
  if(!out||!Array.isArray(out.results))return {ok:false,reason:'malformed_read'};
  rows=out.results;
 }catch{return {ok:false,reason:'unavailable'};}
 if(!rows.every(wellFormedReceipt))return {ok:false,reason:'malformed_receipt'};
 const overflow=rows.length>cap;
 const members=new Set(memberLids.map(String));
 let removals=0,outside=0;
 const candidates=[];
 for(const row of rows.slice(0,cap)){
  if(row.kind==='removed'){removals++;continue;}
  if(!members.has(row.lid)||Number(row.version)>pinVersion){outside++;continue;}
  candidates.push(row);
 }
 let live=new Map();
 if(candidates.length){
  try{
   const indexed=livenessIndexes(await db.prepare(LIVENESS_CATALOGUE).all());
   if(indexed===null)return {ok:false,reason:'malformed_read'};
   if(!indexed)return {ok:false,reason:'liveness_index_absent'};
   const out=await db.prepare(LIVENESS).bind(JSON.stringify(candidates.map(row=>({lid:row.lid,version:Number(row.version)}))),snapshot.snapshotId,pinVersion,snapshot.snapshotId).all();
   live=liveness(candidates,out);
   if(!live)return {ok:false,reason:'malformed_read'};
  }catch{return {ok:false,reason:'unavailable'};}
 }
 let superseded=0;
 const latest=new Map();
 for(const row of candidates){
  if(live.get(row.lid+'\u0000'+Number(row.version))!==true){superseded++;continue;}
  latest.set(row.lid,row);
 }
 try{
  const after=await db.prepare('SELECT version FROM watchlist_current WHERE id=1').first();
  if(Number(after?.version)!==pinVersion)return moved();
 }catch{return {ok:false,reason:'unavailable'};}
 const films={};
 let lookups=0;
 for(const [lid,row] of latest){
  const outcome=servingOutcome(row,{programmeGeneration,now});
  if(outcome.reason==='identity_unresolved'&&outcome.state!=='failed'){
   if(typeof refusalOf!=='function'||lookups>=REFUSAL_LOOKUPS)outcome.identityEvidence='not_checked';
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
 return {ok:true,present:true,complete:!overflow&&!behind,moved:false,overflow,behind,...base,counts,superseded,removals,outside,films};
}
