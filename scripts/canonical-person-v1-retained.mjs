// AIR-763 / ADR 0253: the consumer side of a retained PASS-only Canonical Person V1 terminal replica. Offline helpers only: they read a retained artifact, verify it against the
// originally accepted private report, copy it to a separate working copy and follow the causal delta since the retained terminal fence with the SAME closure rules as the V1 runner.
// Nothing here reads or writes production unless the caller passes a live binding to `refreshWorkingCopy` (read-only: the runner's reconcile reads); it is not the O3 cutover, the atomic
// compare-and-swap or the O3 acceptance gate, and the digest-only freshness helper of the Film proof is not that gate either.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {d1Standin} from '../tests/d1-standin.mjs';
import {stableJson} from '../src/canonical-person-key.js';
import {RETAINED_CONTRACT,RETAINED_NAMES,evidenceSha256,fenceDiff,reconcileReplica,schemaObjectsDigest} from './canonical-person-v1-parity.mjs';

const sha256=value=>crypto.createHash('sha256').update(value).digest('hex');
export class RetainedRefusal extends Error{
 constructor(reason,details={}){super(reason);this.name='RetainedRefusal';this.reason=reason;this.details=details;}
}
const refuse=(reason,details)=>new RetainedRefusal(reason,details);
const HEX64=/^[0-9a-f]{64}$/;

// Verifies the artifact directory and returns the manifest body. Refuses (never repairs): a missing, incomplete, tampered, mutable, symlinked or mismatched artifact, a report that does not
// anchor it in both directions, and incompatible contract/schema pins. `acceptedEvidenceSha256` is the digest the Controller accepted for the original private report and is recorded
// OUTSIDE the artifact: a self-consistent replacement of file, manifest and report together does not satisfy it.
export function verifyRetained({dir,acceptedEvidenceSha256,reportFile,expected={}}){
 if(!HEX64.test(acceptedEvidenceSha256||''))throw refuse('retained_anchor_missing');
 let info;try{info=fs.lstatSync(dir);}catch{throw refuse('retained_missing');}
 if(info.isSymbolicLink()||!info.isDirectory())throw refuse('retained_not_a_directory');
 const names=fs.readdirSync(dir).sort();
 if(!names.includes(RETAINED_NAMES.manifest))throw refuse('retained_incomplete',{members:names.length});
 if(names.length!==2||!names.includes(RETAINED_NAMES.replica))throw refuse('retained_unexpected_member',{members:names.length});
 const stat=name=>{const item=fs.lstatSync(path.join(dir,name));if(item.isSymbolicLink()||!item.isFile())throw refuse('retained_not_a_regular_file',{name});if(item.mode&0o222)throw refuse('retained_not_immutable',{name});return item;};
 stat(RETAINED_NAMES.manifest);stat(RETAINED_NAMES.replica);
 let envelope;try{envelope=JSON.parse(fs.readFileSync(path.join(dir,RETAINED_NAMES.manifest),'utf8'));}catch{throw refuse('retained_manifest_unreadable');}
 if(envelope?.format!==RETAINED_CONTRACT||envelope?.body?.format!==RETAINED_CONTRACT)throw refuse('retained_contract_incompatible',{found:String(envelope?.format??null).slice(0,80)});
 const bodySha=sha256(stableJson(envelope.body));
 if(bodySha!==envelope.manifestBodySha256)throw refuse('retained_manifest_digest_mismatch');
 const file=fs.readFileSync(path.join(dir,RETAINED_NAMES.replica));
 if(file.length!==envelope.body.file?.bytes||sha256(file)!==envelope.body.file?.sha256)throw refuse('retained_file_digest_mismatch');
 if(envelope.evidenceSha256!==acceptedEvidenceSha256)throw refuse('retained_evidence_mismatch',{direction:'envelope_to_accepted'});
 // the other direction: the accepted private report names this manifest body, and its own evidence digest is genuine
 let report;try{report=JSON.parse(fs.readFileSync(reportFile,'utf8'));}catch{throw refuse('retained_report_unreadable');}
 if(!report?.evidence||evidenceSha256(report.evidence)!==report.evidenceSha256||report.evidenceSha256!==acceptedEvidenceSha256)throw refuse('retained_report_mismatch',{direction:'report_to_accepted'});
 if(report.passed!==true||report.ok!==true||report.evidence.retention?.manifestBodySha256!==bodySha||report.evidence.retention?.fileSha256!==envelope.body.file.sha256)throw refuse('retained_report_mismatch',{direction:'report_to_manifest'});
 if(expected.schemaObjectsSha256&&envelope.body.schema?.objectsSha256!==expected.schemaObjectsSha256)throw refuse('retained_schema_incompatible');
 if(expected.operatorSha256&&envelope.body.pins?.operatorSha256!==expected.operatorSha256)throw refuse('retained_pins_incompatible',{pin:'operatorSha256'});
 if(!envelope.body.fence?.revisions?.person||!envelope.body.fence?.revisions?.film)throw refuse('retained_fence_missing');
 return {body:envelope.body,manifestBodySha256:bodySha,evidenceSha256:envelope.evidenceSha256,fileSha256:envelope.body.file.sha256,directory:dir};
}

// A separate, writable copy; the retained original is never opened for writing and its bytes are compared again after the copy.
export async function openWorkingCopy({dir,workDir,...verifyArgs}){
 const retained=verifyRetained({dir,...verifyArgs});
 fs.mkdirSync(workDir,{recursive:true,mode:0o700});
 if(fs.readdirSync(workDir).length)throw refuse('working_copy_dir_not_empty');
 const target=path.join(workDir,'working.sqlite');
 fs.copyFileSync(path.join(dir,RETAINED_NAMES.replica),target,fs.constants.COPYFILE_EXCL);
 fs.chmodSync(target,0o600);
 if(sha256(fs.readFileSync(target))!==retained.fileSha256)throw refuse('retained_file_digest_mismatch',{step:'copy'});
 const db=d1Standin(target);
 // the closure refresh drops and restores the production writers' guard triggers around its writes, exactly as the runner does on its own replica
 const triggers=(await db.prepare("SELECT name,sql FROM sqlite_master WHERE type='trigger' ORDER BY name").bind().all()).results;
 return {...retained,file:target,db,triggers};
}

// The causal delta since the retained terminal fence: appeared (new), increased (changed) and what must refuse. A previously present revision row that is missing or lower still refuses,
// exactly as the runner requires; legitimate retirement shows up as the changed revision of the merged/redirected entities, not as a vanished row.
export function causalDelta(retainedFence,freshFence){
 const refusals=[];
 const appeared={persons:[],films:[]},increased={persons:[],films:[]};
 for(const kind of ['person','film']){
  const key=kind==='person'?'persons':'films';
  for(const [id,before] of Object.entries(retainedFence.revisions[kind])){
   if(!Object.hasOwn(freshFence.revisions[kind],id))refusals.push({reason:'revision_vanished',kind,id});
   else if(freshFence.revisions[kind][id]<before)refusals.push({reason:'revision_regressed',kind,id});
   else if(freshFence.revisions[kind][id]>before)increased[key].push(id);
  }
  for(const id of Object.keys(freshFence.revisions[kind]))if(!Object.hasOwn(retainedFence.revisions[kind],id))appeared[key].push(id);
 }
 const diff=fenceDiff(retainedFence,freshFence);
 return {appeared,increased,markersMoved:diff.markersMoved,countsMoved:diff.countsMoved,refusals,moved:diff.moved};
}

// Refreshes the closure of everything that moved into the working copy with the runner's own reconcile (same closure rules, same count equality, same stops). `live` is a read-only binding.
export async function refreshWorkingCopy({live,working,freshFence,now,observe,budget=null,reason='retained_delta_moved'}){
 const delta=causalDelta(working.body.fence,freshFence);
 if(delta.refusals.length)throw refuse(delta.refusals[0].reason,{refusals:delta.refusals.slice(0,20),count:delta.refusals.length});
 if(delta.markersMoved)throw refuse('retained_authority_moved');
 const out=await reconcileReplica({live,replica:{db:working.db,file:working.file,triggers:working.triggers},before:working.body.fence,after:freshFence,reason,...(now?{now}:{}),...(observe?{observe}:{}),budget});
 return {delta,fence:out.fence,rounds:out.rounds,touched:out.touched,changed:out.changed};
}
export {schemaObjectsDigest};
