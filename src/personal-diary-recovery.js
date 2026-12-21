// AIR-907 (ADR 0246 G3 input). OFFLINE and INERT recovery of the AIR-906 package COMMITMENT from rows read back out of the I4 tables.
//
// Why. The accepted AIR-906 baseline was imported from private files (raw, bundle, plan, package) that no longer exist. Its imported rows do.
// Every imported viewing, lookup, ref and cursor is a create-only INSERT whose parameters are exactly the row's columns plus the package `at`;
// the control row is the compare-and-swap of the unused seed. The ordered rows plus the pinned envelope (planDigest, manifestId, manifestDigest,
// at, chunkStatements) determine every chunk body, every chunk digest and therefore the packageDigest. This module recomputes that commitment
// with the SAME mapping, chunking and digest code as the package builder (`importSections`, `assembleChunks`, `packageCommitment`) and compares
// it with the accepted pin. A match proves that the rows now in the tables are the rows of the accepted package. Any difference is a typed refusal.
//
// What this is NOT. It is not the lost plan or package bytes: pending and excluded keys were never stored (`personal_viewing.film_id` is required;
// malformed entries stay in the plan only). A matching packageDigest does not recreate them. Nothing here fabricates AIR-906 `plan.json` /
// `package.json`, and `verifyPlan`/`verifyPackage` are untouched. The result is a typed `recovered_baseline_evidence` value. It reads no database:
// the caller supplies the readback rows.
//
// Ref order. `personal_removal_ref` has no document-array column: capture SELECT and the table PK are `(lid, event_key)`. The accepted package
// emitted refs in planner order (`planLookup` keeps each lookup's document array, `importSections` groups by lid). Recovery therefore takes an
// external overlapping order witness — a later freeze whose overlapping ref keys still follow those arrays — and reorders captured VALUES into
// that order before packaging. Primary-key order is not the package order. Extra later keys in the witness are ignored. Captured keys missing
// from the later freeze stay in the recovered baseline (appended in PK order after the overlapping sequence) so G2 catch-up can DELETE those
// vanished imported lookups/refs; they do not refuse the commitment. Two or more refs on one lid without a witness is `recovery_ref_order_required`. A leftover
// that cannot reconstruct the original document-array order of a ≥2-ref lid is `recovery_commitment_mismatch` against the accepted pin.
import {canonicalJson,sectionDigest} from './personal-baseline.js';
import {DOCUMENT_KEYS} from './personal-diary-freeze.js';
import {assembleChunks,importSections,packageCommitment,PersonalDiaryImportError} from './personal-diary-import.js';

const refuse=(code,detail)=>new PersonalDiaryImportError(code,detail);
const HEX=/^[0-9a-f]{64}$/;
const ISO=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/;
const text=(a,b)=>(a<b?-1:a>b?1:0);
const nul=v=>v===undefined||v===null?null:v;
const num=v=>v==null?null:Number(v);

export const RECOVERY_TABLES={
 personal_viewing:['film_id','viewing_key','key_basis','viewing_id','watched_date','viewings','viewings_certain','rating_at_entry','ratings_at_entry_json','rewatch','rewatch_rows','rewatch_unknown_rows','identity_lid','aliases_json','changes_json','first_observed_at','observed_at','page','rev','updated_at'],
 personal_removal_lookup:['lid','film_id','url','state','attempts','enqueued_at','next_attempt_at','last_attempt_at','last_result','last_error','rating','checked_at','claim_token','claim_at','legacy','legacy_link_json','rev','updated_at'],
 personal_removal_ref:['lid','event_key','source_run_id','at','resolved','checked_at','issue'],
 personal_removal_control:['id','rev','dropped_refs','paused_until','paused_by','legacy_link_json','updated_at'],
 personal_diary_cursor:['id','rev','newest_watched_date','oldest_watched_date','reached_end','resume_page','window_recent','last_attempt_at','last_success_at','last_failure_at','last_outcome','stop_reason','counts_json','writer_run_id','writer_step','updated_at'],
};
const KEY_COLUMNS={
 personal_viewing:['film_id','viewing_key'],personal_removal_lookup:['lid'],personal_removal_ref:['lid','event_key'],
 personal_removal_control:['id'],personal_diary_cursor:['id'],
};

function checkPins(pins){
 if(!pins||typeof pins!=='object')throw refuse('recovery_pin_invalid','pins');
 for(const f of ['planDigest','manifestDigest','packageDigest'])if(typeof pins[f]!=='string'||!HEX.test(pins[f]))throw refuse('recovery_pin_invalid',f);
 if(typeof pins.manifestId!=='string'||!pins.manifestId)throw refuse('recovery_pin_invalid','manifestId');
 if(typeof pins.at!=='string'||!ISO.test(pins.at))throw refuse('recovery_pin_invalid','at');
 if(!Number.isInteger(pins.chunkStatements)||pins.chunkStatements<24)throw refuse('recovery_pin_invalid','chunkStatements');
 if(!Number.isInteger(pins.chunks)||pins.chunks<1)throw refuse('recovery_pin_invalid','chunks');
 if(!Number.isInteger(pins.rows)||pins.rows<1)throw refuse('recovery_pin_invalid','rows');
}
const keyOf=(table,row)=>KEY_COLUMNS[table].map(c=>row[c]).join('|');
function checkRows(readback){
 if(!readback||typeof readback!=='object')throw refuse('recovery_readback_invalid','readback');
 const out={};
 for(const [table,columns] of Object.entries(RECOVERY_TABLES)){
  const rows=readback[table];
  if(!Array.isArray(rows))throw refuse('recovery_readback_invalid',table+': not an array');
  const seen=new Set();
  for(const row of rows){
   if(!row||typeof row!=='object'||Array.isArray(row))throw refuse('recovery_readback_invalid',table+': row');
   for(const c of columns)if(!(c in row))throw refuse('recovery_readback_invalid',table+': missing column '+c);
   const key=keyOf(table,row);
   if(seen.has(key))throw refuse('recovery_readback_invalid',table+': duplicate key');
   seen.add(key);
  }
  out[table]=rows;
 }
 return out;
}
function checkUntouched(tables,{at}){
 const moved=[];
 for(const r of tables.personal_viewing)if(Number(r.rev)!==1||r.updated_at!==at)moved.push('personal_viewing:'+keyOf('personal_viewing',r));
 for(const r of tables.personal_removal_lookup)if(Number(r.rev)!==1||r.updated_at!==at)moved.push('personal_removal_lookup:'+keyOf('personal_removal_lookup',r));
 for(const r of tables.personal_removal_control)if(Number(r.rev)!==2||r.updated_at!==at)moved.push('personal_removal_control:'+keyOf('personal_removal_control',r));
 for(const r of tables.personal_diary_cursor)if(Number(r.rev)!==1||r.updated_at!==at)moved.push('personal_diary_cursor:'+keyOf('personal_diary_cursor',r));
 if(moved.length)throw refuse('recovery_row_moved',JSON.stringify({count:moved.length,keys:moved.slice(0,10)}));
}

export const projectViewing=r=>({filmId:r.filmId,viewingKey:r.viewingKey,keyBasis:r.keyBasis,viewingId:nul(r.viewingId),watchedDate:nul(r.watchedDate),
 viewings:Number(r.viewings),viewingsCertain:Number(r.viewingsCertain),ratingAtEntry:num(r.ratingAtEntry),ratingsAtEntryJson:r.ratingsAtEntryJson,
 rewatch:r.rewatch,rewatchRows:num(r.rewatchRows),rewatchUnknownRows:num(r.rewatchUnknownRows),identityLid:nul(r.identityLid),
 aliasesJson:r.aliasesJson,changesJson:r.changesJson,firstObservedAt:r.firstObservedAt,observedAt:r.observedAt,page:Number(r.page)});
export const projectLookup=r=>({lid:r.lid,filmId:nul(r.filmId),url:r.url,state:r.state,attempts:Number(r.attempts),enqueuedAt:r.enqueuedAt,
 nextAttemptAt:nul(r.nextAttemptAt),lastAttemptAt:nul(r.lastAttemptAt),lastResult:nul(r.lastResult),lastError:nul(r.lastError),rating:num(r.rating),
 checkedAt:nul(r.checkedAt),claimToken:nul(r.claimToken),claimAt:nul(r.claimAt),legacy:Number(r.legacy),legacyLinkJson:nul(r.legacyLinkJson)});
export const projectRef=r=>({lid:r.lid,eventKey:r.eventKey,sourceRunId:nul(r.sourceRunId),at:nul(r.at),resolved:Number(r.resolved),checkedAt:nul(r.checkedAt),issue:nul(r.issue)});
export const projectControl=r=>r?{droppedRefs:Number(r.droppedRefs),pausedUntil:nul(r.pausedUntil),pausedBy:nul(r.pausedBy),legacyLinkJson:nul(r.legacyLinkJson)}:null;
export const projectCursor=r=>r?{newestWatchedDate:nul(r.newestWatchedDate),oldestWatchedDate:nul(r.oldestWatchedDate),reachedEnd:Number(r.reachedEnd),
 resumePage:num(r.resumePage),windowRecent:Number(r.windowRecent),lastAttemptAt:nul(r.lastAttemptAt),lastSuccessAt:nul(r.lastSuccessAt),
 lastFailureAt:nul(r.lastFailureAt),lastOutcome:nul(r.lastOutcome),stopReason:nul(r.stopReason),countsJson:nul(r.countsJson),
 writerRunId:nul(r.writerRunId),writerStep:nul(r.writerStep)}:null;

export function orderCapturedRefs(captured,witness){
 if(!Array.isArray(witness))throw refuse('recovery_ref_order_invalid','refOrder');
 const byKey=new Map();
 for(const r of captured){
  const k=r.lid+'|'+r.eventKey;
  if(byKey.has(k))throw refuse('recovery_readback_invalid','personal_removal_ref: duplicate key');
  byKey.set(k,r);
 }
 const ordered=[],seen=new Set();
 for(const w of witness){
  if(!w||typeof w!=='object'||typeof w.lid!=='string'||typeof w.eventKey!=='string')throw refuse('recovery_ref_order_invalid','entry');
  const k=w.lid+'|'+w.eventKey;
  const row=byKey.get(k);
  if(!row)continue;
  if(seen.has(k))throw refuse('recovery_ref_order_invalid','duplicate');
  ordered.push(row);
  seen.add(k);
 }
 const leftover=[...byKey.values()].filter(r=>!seen.has(r.lid+'|'+r.eventKey))
  .sort((a,b)=>text(a.lid,b.lid)||text(a.eventKey,b.eventKey));
 return ordered.concat(leftover);
}
const refKeyCount=refs=>{
 const n=new Map();
 for(const r of refs)n.set(r.lid,(n.get(r.lid)||0)+1);
 return n;
};

const viewingRow=r=>({filmId:r.film_id,viewingKey:r.viewing_key,keyBasis:r.key_basis,viewingId:nul(r.viewing_id),watchedDate:nul(r.watched_date),
 viewings:Number(r.viewings),viewingsCertain:Number(r.viewings_certain),ratingAtEntry:num(r.rating_at_entry),ratingsAtEntryJson:r.ratings_at_entry_json,
 rewatch:r.rewatch,rewatchRows:num(r.rewatch_rows),rewatchUnknownRows:num(r.rewatch_unknown_rows),identityLid:nul(r.identity_lid),
 aliasesJson:r.aliases_json,changesJson:r.changes_json,firstObservedAt:r.first_observed_at,observedAt:r.observed_at,page:Number(r.page),
 sourceKey:DOCUMENT_KEYS.diaryHistory+'#'+r.viewing_key});
const lookupRow=r=>({lid:r.lid,filmId:nul(r.film_id),url:r.url,state:r.state,attempts:Number(r.attempts),enqueuedAt:r.enqueued_at,
 nextAttemptAt:nul(r.next_attempt_at),lastAttemptAt:nul(r.last_attempt_at),lastResult:nul(r.last_result),lastError:nul(r.last_error),rating:num(r.rating),
 checkedAt:nul(r.checked_at),claimToken:nul(r.claim_token),claimAt:nul(r.claim_at),legacy:Number(r.legacy),legacyLinkJson:nul(r.legacy_link_json),
 sourceKey:DOCUMENT_KEYS.removalQueue+'#'+r.lid});
const refRow=r=>({lid:r.lid,eventKey:r.event_key,sourceRunId:nul(r.source_run_id),at:nul(r.at),resolved:Number(r.resolved),checkedAt:nul(r.checked_at),issue:nul(r.issue)});
const controlRow=r=>({droppedRefs:Number(r.dropped_refs),pausedUntil:nul(r.paused_until),pausedBy:nul(r.paused_by),legacyLinkJson:nul(r.legacy_link_json),sourceKey:DOCUMENT_KEYS.removalQueue});
const cursorRow=r=>({newestWatchedDate:nul(r.newest_watched_date),oldestWatchedDate:nul(r.oldest_watched_date),reachedEnd:Number(r.reached_end),
 resumePage:num(r.resume_page),windowRecent:Number(r.window_recent),lastAttemptAt:nul(r.last_attempt_at),lastSuccessAt:nul(r.last_success_at),
 lastFailureAt:nul(r.last_failure_at),lastOutcome:nul(r.last_outcome),stopReason:nul(r.stop_reason),countsJson:nul(r.counts_json),
 writerRunId:nul(r.writer_run_id),writerStep:nul(r.writer_step)});

export async function recoverDiaryCommitment(readback,pins,{refOrder}={}){
 checkPins(pins);
 const tables=checkRows(readback);
 checkUntouched(tables,pins);
 const capturedRefs=tables.personal_removal_ref.map(refRow);
 let refs;
 if(refOrder!==undefined)refs=orderCapturedRefs(capturedRefs,refOrder);
 else if([...refKeyCount(capturedRefs).values()].some(n=>n>=2))throw refuse('recovery_ref_order_required','document array order of overlapping refs');
 else refs=capturedRefs.sort((a,b)=>text(a.lid,b.lid)||text(a.eventKey,b.eventKey));
 const rows={
  viewings:tables.personal_viewing.map(viewingRow).sort((a,b)=>text(a.viewingKey,b.viewingKey)),
  lookups:tables.personal_removal_lookup.map(lookupRow).sort((a,b)=>text(a.lid,b.lid)),
  refs,
  control:tables.personal_removal_control[0]?controlRow(tables.personal_removal_control[0]):null,
  cursor:tables.personal_diary_cursor[0]?cursorRow(tables.personal_diary_cursor[0]):null,
 };
 let chunks;
 try{chunks=await assembleChunks(importSections(rows),{at:pins.at,chunkStatements:pins.chunkStatements});}
 catch(error){throw refuse('recovery_commitment_mismatch','rows cannot be packaged: '+(error.code??error.message));}
 const total=chunks.reduce((n,c)=>n+c.items.length,0);
 if(chunks.length!==pins.chunks||total!==pins.rows)throw refuse('recovery_accounting_mismatch',JSON.stringify({chunks:chunks.length,rows:total,pinnedChunks:pins.chunks,pinnedRows:pins.rows}));
 const packageDigest=await packageCommitment({planDigest:pins.planDigest,manifestId:pins.manifestId,manifestDigest:pins.manifestDigest,at:pins.at,chunkStatements:pins.chunkStatements,chunks});
 if(packageDigest!==pins.packageDigest)throw refuse('recovery_commitment_mismatch',JSON.stringify({computed:packageDigest,pinned:pins.packageDigest}));
 const counts={viewings:rows.viewings.length,lookups:rows.lookups.length,refs:rows.refs.length,control:rows.control?1:0,cursor:rows.cursor?1:0};
 const rowSets={};
 for(const [table,list] of Object.entries(tables))rowSets[table]=await sectionDigest([...list].map(r=>canonicalJson(r)).sort());
 return {
  kind:'recovered_baseline_evidence',version:1,readOnly:true,liveExecution:false,
  proves:'the supplied I4 rows reproduce the accepted package commitment (every chunk digest) under the pinned envelope',
  doesNotRecover:['raw','bundle','plan','package bytes','pending keys','excluded keys','import receipts'],
  pendingRecovered:false,excludedRecovered:false,
  envelope:{planDigest:pins.planDigest,manifestId:pins.manifestId,manifestDigest:pins.manifestDigest,at:pins.at,chunkStatements:pins.chunkStatements},
  packageDigest,chunks:chunks.length,rows:total,counts,rowSets,
  baselineRows:rows,
 };
}
