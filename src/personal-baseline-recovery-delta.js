// AIR-903 (ADR 0246 G3 input). OFFLINE and INERT: the baseline-to-later-plan DELTA computed from a SAVED recovery capture instead of the lost AIR-902 plan.
//
// The saved capture file is never trusted as a summary. Before a row is compared this consumer REVALIDATES it from the rows themselves:
//   1. the capture pins (guard, Stage A, ratings, accepted counts) satisfy the preconditions and the two pin reads agree;
//   2. every table's row-set digest equals the one the capture recorded;
//   3. the rows reproduce the accepted AIR-902 package commitment (`recoverBaselineCommitment`, the same builder code) and the summary's own packageDigest, chunk and row counts equal that recomputation.
// Any failure is a typed refusal and nothing is compared. Only then is the delta planned by the SAME core as `planBaselineDelta` (`deltaAgainst`), so every rule (immutable payload,
// superseded evidence, history, lineage, settlement, promotion) is the accepted one.
//
// Rows are compared as CANONICAL IMPORTED-ROW PROJECTIONS, never as whole plan objects: a planned fact carries planner-only fields (`origin`) that were never imported, so a recovered row
// cannot carry them and must not be compared on them. Both sides are projected through the same field lists (the columns the package writes); nothing that was not imported is invented.
// The result carries `baseCommitment` (the recovered package commitment) in place of a base plan digest; no plan digest is claimed for the recovered side.
import {rowSetDigest} from './personal-baseline-freeze.js';
import {canonicalJson} from './personal-baseline.js';
import {deltaAgainst,verifyPlan,PersonalImportError} from './personal-baseline-import.js';
import {recoverBaselineCommitment,RECOVERY_TABLES} from './personal-baseline-recovery.js';
import {ACCEPTED_AIR_902,checkRecoveryPreconditions,validatePinImage,stable} from './personal-baseline-recovery-capture.js';

const refuse=(code,detail)=>new PersonalImportError(code,detail);
const nul=v=>v===undefined?null:v;
export const projectFact=f=>({filmId:f.filmId,kind:f.kind,value:f.value,observedAt:f.observedAt,source:f.source,sourceRef:nul(f.sourceRef),sourceKey:f.sourceKey,ingestedAt:nul(f.ingestedAt),observationId:f.observationId,effectiveOn:nul(f.effectiveOn)});
export const projectFloor=f=>({filmId:f.filmId,kind:f.kind,value:f.value,observedAt:f.observedAt,source:f.source,sourceRef:nul(f.sourceRef),sourceKey:f.sourceKey,observationId:f.observationId});
export const projectHistory=h=>({eventId:h.eventId,originFilmId:h.originFilmId,filmId:h.filmId,kind:h.kind,occurrence:h.occurrence,recordedAt:h.recordedAt,value:h.value,observedAt:h.observedAt,source:h.source,sourceRef:nul(h.sourceRef),observationId:h.observationId,
 previous:h.previous?{value:h.previous.value,observedAt:h.previous.observedAt,source:h.previous.source,observationId:h.previous.observationId}:null});

// Revalidate a saved capture (the parsed file or its text) against the reviewed accepted envelope; returns the recomputed evidence.
export async function revalidateSavedCapture(saved,accepted=ACCEPTED_AIR_902){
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
 const evidence=await recoverBaselineCommitment(file.tables,accepted.pins);
 const s=file.evidence;
 if(s.packageDigest!==evidence.packageDigest||s.chunks!==evidence.chunks||s.rows!==evidence.rows||JSON.stringify(s.counts)!==JSON.stringify(evidence.counts))throw refuse('capture_summary_mismatch');
 return evidence;
}

// Provenance: self-consistent metadata proves nothing about WHICH capture this is. The retained file's exact bytes are bound to the capture SHA-256 recorded OUTSIDE the file (the
// operator's report and the Trello record), and only then revalidated from the rows. A different, edited or re-serialized file is refused before anything is parsed.
const hex=async buffer=>[...new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256',buffer))].map(b=>b.toString(16).padStart(2,'0')).join('');
export async function loadRetainedCapture(bytes,captureSha256,accepted=ACCEPTED_AIR_902){
 if(typeof bytes!=='string'&&!(bytes instanceof Uint8Array))throw refuse('capture_invalid','retained bytes');
 if(typeof captureSha256!=='string'||!/^[0-9a-f]{64}$/.test(captureSha256))throw refuse('capture_provenance','the external capture sha256 is required');
 const buffer=typeof bytes==='string'?new TextEncoder().encode(bytes):new Uint8Array(bytes);
 if(await hex(buffer)!==captureSha256)throw refuse('capture_provenance','retained bytes do not match the externally recorded sha256');
 const evidence=await revalidateSavedCapture(new TextDecoder().decode(buffer),accepted);
 return {captureSha256,bytes:buffer.byteLength,evidence};
}

// The delta from an ALREADY VERIFIED recovered image (the evidence `revalidateSavedCapture` / `loadRetainedCapture` returned). Both planRecoveredBaselineDelta and the Stage A cutover
// derive their delta through here, so the cutover never compares against an independently supplied parsed capture or a mutable summary.
export async function deltaFromVerifiedEvidence(evidence,nextPlan,accepted=ACCEPTED_AIR_902){
 await verifyPlan(nextPlan);
 const rows=evidence.baselineRows;
 const base={facts:rows.facts.map(projectFact),floors:rows.floors.map(projectFloor),history:rows.history.map(projectHistory),lineage:rows.lineage.map(l=>({legacyKey:l.legacyKey,filmId:l.filmId})),evidence:rows.observations};
 const next={...nextPlan,plannedFacts:nextPlan.plannedFacts.map(projectFact),plannedFloors:nextPlan.plannedFloors.map(projectFloor),plannedHistory:nextPlan.plannedHistory.map(projectHistory)};
 const p=accepted.pins;
 return deltaAgainst(base,next,{basePlanDigest:null,baseManifest:p.manifestId,
  extra:{baseCommitment:{kind:'recovered_baseline',packageDigest:evidence.packageDigest,planDigest:p.planDigest,manifestDigest:p.manifestDigest,at:p.at,chunks:evidence.chunks,rows:evidence.rows,counts:evidence.counts}}});
}

export async function planRecoveredBaselineDelta(saved,nextPlan,accepted=ACCEPTED_AIR_902){
 return deltaFromVerifiedEvidence(await revalidateSavedCapture(saved,accepted),nextPlan,accepted);
}
