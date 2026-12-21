// AIR-907 (ADR 0246 G3 input). OFFLINE and INERT: the baseline-to-later-plan DELTA computed from a SAVED recovery capture instead of the lost AIR-906 plan.
//
// The saved capture file is never trusted as a summary. Before a row is compared this consumer REVALIDATES it from the rows themselves:
//   1. the capture pins satisfy the preconditions and the two pin reads agree;
//   2. every table's row-set digest equals the one the capture recorded;
//   3. the rows reproduce the accepted AIR-906 package commitment (`recoverDiaryCommitment`) under the later freeze's overlapping document-array
//      ref order (extra later keys ignored; captured keys missing from the later freeze stay in the recovered baseline so G2 catch-up can DELETE them), and the
//      summary's own packageDigest, chunk and row counts equal that recomputation.
// Any failure is a typed refusal and nothing is compared. Only then is the delta planned by the SAME core as `planDiaryDelta` (`diaryDeltaFromSides`).
//
// Pending and excluded keys are not stored in I4. This consumer does not invent them: the recovered side records `pendingRecovered: false` /
// `excludedRecovered: false` and does not treat an empty pending list as proof the baseline had none. A later freeze that attributes a viewing
// the recovered rows do not hold is `viewings.added` (the same INSERT catch-up would perform for a promotion). Disappeared pending keys cannot
// be detected and are not guessed. No plan digest is claimed for the recovered side.
import {rowSetDigest} from './personal-diary-freeze.js';
import {canonicalJson} from './personal-baseline.js';
import {diaryDeltaFromSides,verifyPlan,PersonalDiaryImportError} from './personal-diary-import.js';
import {projectControl,projectCursor,projectLookup,projectRef,projectViewing,recoverDiaryCommitment,RECOVERY_TABLES} from './personal-diary-recovery.js';
import {ACCEPTED_AIR_906,checkRecoveryPreconditions,validatePinImage,stable} from './personal-diary-recovery-capture.js';

const refuse=(code,detail)=>new PersonalDiaryImportError(code,detail);

export async function revalidateSavedCapture(saved,accepted=ACCEPTED_AIR_906,{refOrder}={}){
 let file=saved;
 if(typeof saved==='string'){try{file=JSON.parse(saved);}catch{throw refuse('capture_invalid','not JSON');}}
 if(!file||file.kind!=='recovery_capture'||!file.tables||typeof file.tables!=='object'||!file.evidence||file.evidence.kind!=='recovered_baseline_evidence')throw refuse('capture_invalid','shape');
 const claimed=file.evidence.capture;
 if(!claimed?.pins?.before||!claimed.pins.after||!claimed.rowSets||typeof claimed.rowSets!=='object')throw refuse('capture_invalid','capture pins and row sets');
 validatePinImage(claimed.pins.after,'after');
 checkRecoveryPreconditions({pins:claimed.pins},{counts:accepted.counts});
 if(canonicalJson(stable(claimed.pins.before))!==canonicalJson(stable(claimed.pins.after)))throw refuse('capture_unstable','the saved pins disagree');
 for(const table of Object.keys(RECOVERY_TABLES)){
  if(!Array.isArray(file.tables[table]))throw refuse('capture_invalid',table);
  if(await rowSetDigest(file.tables[table])!==claimed.rowSets[table])throw refuse('capture_rowset_mismatch',table);
 }
 const evidence=await recoverDiaryCommitment(file.tables,accepted.pins,{refOrder});
 const s=file.evidence;
 if(s.packageDigest!==evidence.packageDigest||s.chunks!==evidence.chunks||s.rows!==evidence.rows||JSON.stringify(s.counts)!==JSON.stringify(evidence.counts))throw refuse('capture_summary_mismatch');
 if(s.pendingRecovered!==false||s.excludedRecovered!==false)throw refuse('capture_summary_mismatch','pending or excluded must stay unrecovered');
 return evidence;
}

const hex=async buffer=>[...new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256',buffer))].map(b=>b.toString(16).padStart(2,'0')).join('');
export async function loadRetainedCapture(bytes,captureSha256,accepted=ACCEPTED_AIR_906,{refOrder}={}){
 if(typeof bytes!=='string'&&!(bytes instanceof Uint8Array))throw refuse('capture_invalid','retained bytes');
 if(typeof captureSha256!=='string'||!/^[0-9a-f]{64}$/.test(captureSha256))throw refuse('capture_provenance','the external capture sha256 is required');
 const buffer=typeof bytes==='string'?new TextEncoder().encode(bytes):new Uint8Array(bytes);
 if(await hex(buffer)!==captureSha256)throw refuse('capture_provenance','retained bytes do not match the externally recorded sha256');
 const evidence=await revalidateSavedCapture(new TextDecoder().decode(buffer),accepted,{refOrder});
 return {captureSha256,bytes:buffer.byteLength,evidence};
}

export async function deltaFromVerifiedEvidence(evidence,nextPlan,accepted=ACCEPTED_AIR_906){
 await verifyPlan(nextPlan);
 const rows=evidence.baselineRows;
 const base={
  viewings:rows.viewings.map(projectViewing),lookups:rows.lookups.map(projectLookup),refs:rows.refs.map(projectRef),
  control:projectControl(rows.control),cursor:projectCursor(rows.cursor),pending:[],excluded:[],
 };
 const next={
  ...nextPlan,
  viewings:nextPlan.viewings.map(projectViewing),lookups:nextPlan.lookups.map(projectLookup),refs:nextPlan.refs.map(projectRef),
  control:projectControl(nextPlan.control),cursor:projectCursor(nextPlan.cursor),
 };
 const p=accepted.pins;
 return diaryDeltaFromSides(base,next,{basePlanDigest:null,pendingRecovered:false,excludedRecovered:false,
  extra:{baseCommitment:{kind:'recovered_baseline',packageDigest:evidence.packageDigest,planDigest:p.planDigest,manifestDigest:p.manifestDigest,at:p.at,chunks:evidence.chunks,rows:evidence.rows,counts:evidence.counts},
   pendingUnrecovered:true,excludedUnrecovered:true}});
}

export async function planRecoveredDiaryDelta(saved,nextPlan,accepted=ACCEPTED_AIR_906){
 return deltaFromVerifiedEvidence(await revalidateSavedCapture(saved,accepted,{refOrder:nextPlan.refs}),nextPlan,accepted);
}
