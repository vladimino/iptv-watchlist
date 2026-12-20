// AIR-763 / ADR 0253: the consumer side of a retained PASS-only Canonical Person V1 terminal replica. Offline helpers only: they read a retained artifact, verify it against the
// originally accepted private report, copy it to a separate working copy and follow the causal delta since the last REFLECTED fence with the SAME closure rules as the V1 runner.
// Nothing here reads or writes production unless the caller passes a live binding to `refreshWorkingCopy` (read-only: the runner's reconcile reads); it is not the O3 cutover, the atomic
// compare-and-swap or the O3 acceptance gate, and the digest-only freshness helper of the Film proof is not that gate either.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {PRODUCTION_DATABASE_NAME} from './published-epg-production.mjs';
import {d1Standin} from '../tests/d1-standin.mjs';
import {stableJson} from '../src/canonical-person-key.js';
import {PARITY_VERSION} from '../src/domain/canonical-person-parity.js';
import {applyMigrations,migrationsIdentity} from './local-d1.mjs';
import {EXTRACT_TABLES,PERSON_AUTHORITY_FENCE_MARKERS,REPORT_VERSION,RETAINED_CONTRACT,RETAINED_NAMES,assertNoSymlinkComponents,evidenceSha256,fenceDiff,insideRepository,markerRowsMoved,pathsOverlap,readMarkers,reconcileReplica,revisionMapDigest,schemaObjectsDigest,schemaObjectsSql} from './canonical-person-v1-parity.mjs';

const sha256=value=>crypto.createHash('sha256').update(value).digest('hex');
export class RetainedRefusal extends Error{
 constructor(reason,details={}){super(reason);this.name='RetainedRefusal';this.reason=reason;this.details=details;}
}
const refuse=(reason,details)=>new RetainedRefusal(reason,details);
const HEX64=/^[0-9a-f]{64}$/,HEX40=/^[0-9a-f]{40}$/;
const sameJson=(a,b)=>stableJson(a)===stableJson(b);
const exactKeys=(value,keys)=>value&&typeof value==='object'&&!Array.isArray(value)&&sameJson(Object.keys(value).sort(),[...keys].sort());

// The consuming implementation's own compatibility envelope, computed from the repository migrations it was built with (a fresh scratch replica; no production). The APPROVED pins of the original
// V1 run (operator SHA-256 and tree, recorded with the Controller-accepted report) are supplied separately: the consuming code need not equal the V1 code that produced the artifact. The envelope
// still records the whole numbered chain identity and schema_contract.version as facts of this checkout; verifyRetained does not refuse an accepted V1 when only those whole-chain pins differ.
export async function currentCompatibility({migrationsDir}={}){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'v1-compat-'));
 try{
  const file=path.join(dir,'scratch.sqlite'),db=d1Standin(file);
  const applied=await (migrationsDir?applyMigrations(db,migrationsDir):applyMigrations(db));
  const rows=(await db.prepare(schemaObjectsSql).bind().all()).results;
  return {contract:RETAINED_CONTRACT,schemaObjectsSha256:schemaObjectsDigest(rows),migrationsIdentity:await migrationsIdentity(migrationsDir),schemaVersion:applied.version,harnessVersion:PARITY_VERSION,reportVersion:REPORT_VERSION,tables:EXTRACT_TABLES.map(spec=>spec.name)};
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
}
const CONSUMER_KEYS=['contract','schemaObjectsSha256','migrationsIdentity','schemaVersion','harnessVersion','reportVersion','tables'];
function validateExpected(expected){
 if(!exactKeys(expected,['approved','consumer']))throw refuse('retained_expected_invalid',{step:'shape'});
 if(!exactKeys(expected.approved,['operatorSha256','tree'])||!HEX64.test(expected.approved.operatorSha256)||!HEX40.test(expected.approved.tree))throw refuse('retained_expected_invalid',{step:'approved'});
 const c=expected.consumer;
 if(!exactKeys(c,CONSUMER_KEYS)||!HEX64.test(c.schemaObjectsSha256)||!Number.isSafeInteger(c.schemaVersion)||!Array.isArray(c.tables)||c.migrationsIdentity===undefined||c.migrationsIdentity===null)throw refuse('retained_expected_invalid',{step:'consumer'});
 return expected;
}
// The terminal fence is private proof input: structurally valid maps and counts whose digests recompute.
export function validateTerminalFence(fence,tables){
 const bad=step=>refuse('retained_fence_malformed',{step});
 if(!fence||typeof fence!=='object')throw bad('object');
 for(const kind of ['person','film']){
  const map=fence.revisions?.[kind];
  if(!map||typeof map!=='object'||Array.isArray(map))throw bad(kind);
  for(const [id,revision] of Object.entries(map))if(!id||!Number.isSafeInteger(revision)||revision<0)throw bad(kind+'_row');
 }
 if(!exactKeys(fence.counts??null,tables)||Object.values(fence.counts).some(n=>!Number.isSafeInteger(n)||n<0))throw bad('counts');
 if(!fence.markers||typeof fence.markers!=='object'||Array.isArray(fence.markers))throw bad('markers');
 for(const key of ['personDigest','filmDigest','markersDigest','countsDigest'])if(!HEX64.test(fence[key]??''))throw bad(key);
 const recomputed={personRows:Object.keys(fence.revisions.person).length,filmRows:Object.keys(fence.revisions.film).length,personDigest:revisionMapDigest(fence.revisions.person),filmDigest:revisionMapDigest(fence.revisions.film),markersDigest:sha256(stableJson(fence.markers)),countsDigest:sha256(stableJson(fence.counts))};
 for(const [key,value] of Object.entries(recomputed))if(fence[key]!==value)throw refuse('retained_fence_digest_mismatch',{field:key});
 return fence;
}
const summaryOf=fence=>({at:fence.at,personRows:fence.personRows,filmRows:fence.filmRows,personDigest:fence.personDigest,filmDigest:fence.filmDigest,markersDigest:fence.markersDigest,countsDigest:fence.countsDigest});

// Verifies the artifact directory and returns the manifest body. Refuses (never repairs): a missing, incomplete, tampered, public, mutable, symlinked or mismatched artifact, a report that does not
// anchor it in both directions, and ANY absent, unknown or incompatible pin. `acceptedEvidenceSha256` is the digest the Controller accepted for the original private report and is recorded OUTSIDE the
// artifact: a self-consistent replacement of file, manifest and report together does not satisfy it. `expected` is mandatory and complete: {approved:{operatorSha256,tree}, consumer:{...currentCompatibility()}}.
export function verifyRetained({dir,acceptedEvidenceSha256,reportFile,expected}){
 if(!HEX64.test(acceptedEvidenceSha256||''))throw refuse('retained_anchor_missing');
 validateExpected(expected);
 const abs=path.resolve(dir);
 try{assertNoSymlinkComponents(abs,'retained_path_symlink');}catch(error){throw refuse(error.reason??'retained_path_symlink',error.detail??{});}
 let info;try{info=fs.lstatSync(abs);}catch{throw refuse('retained_missing');}
 if(info.isSymbolicLink()||!info.isDirectory())throw refuse('retained_not_a_directory');
 if(insideRepository(abs))throw refuse('retained_in_repository');
 const owned=item=>typeof process.getuid!=='function'||item.uid===process.getuid();
 if((info.mode&0o777)!==0o700||!owned(info))throw refuse('retained_not_private',{name:'directory',mode:(info.mode&0o777).toString(8)});
 const names=fs.readdirSync(abs).sort();
 if(!names.includes(RETAINED_NAMES.manifest))throw refuse('retained_incomplete',{members:names.length});
 if(names.length!==2||!names.includes(RETAINED_NAMES.replica))throw refuse('retained_unexpected_member',{members:names.length});
 for(const name of [RETAINED_NAMES.manifest,RETAINED_NAMES.replica]){
  const item=fs.lstatSync(path.join(abs,name));
  if(item.isSymbolicLink()||!item.isFile())throw refuse('retained_not_a_regular_file',{name});
  if((item.mode&0o777)!==0o400||!owned(item))throw refuse('retained_not_private',{name,mode:(item.mode&0o777).toString(8)});
 }
 let envelope;try{envelope=JSON.parse(fs.readFileSync(path.join(abs,RETAINED_NAMES.manifest),'utf8'));}catch{throw refuse('retained_manifest_unreadable');}
 if(envelope?.format!==RETAINED_CONTRACT||envelope?.body?.format!==RETAINED_CONTRACT||expected.consumer.contract!==RETAINED_CONTRACT)throw refuse('retained_contract_incompatible',{found:String(envelope?.format??null).slice(0,80)});
 const body=envelope.body,bodySha=sha256(stableJson(body));
 if(bodySha!==envelope.manifestBodySha256)throw refuse('retained_manifest_digest_mismatch');
 const file=fs.readFileSync(path.join(abs,RETAINED_NAMES.replica));
 if(file.length!==body.file?.bytes||sha256(file)!==body.file?.sha256)throw refuse('retained_file_digest_mismatch');
 if(envelope.evidenceSha256!==acceptedEvidenceSha256)throw refuse('retained_evidence_mismatch',{direction:'envelope_to_accepted'});
 // compatibility: the approved original pins and the consuming implementation, all explicit (an unsupported value is a refusal, never ignored)
 const c=expected.consumer,a=expected.approved;
 if(body.pins?.operatorSha256!==a.operatorSha256||body.pins?.tree!==a.tree)throw refuse('retained_pins_incompatible',{pin:'approved_operator_tree'});
 // Person-relevant schema objects only. The whole numbered chain identity and schema_contract.version are not V1-invalidation
 // pins: a later unrelated migration (for example Predictions P8 shadow tables) must not force a recapture.
 if(body.schema?.objectsSha256!==c.schemaObjectsSha256)throw refuse('retained_schema_incompatible',{pin:'objects'});
 if(body.scope?.harnessVersion!==c.harnessVersion||body.scope?.reportVersion!==c.reportVersion)throw refuse('retained_contract_incompatible',{pin:'harness_report_version'});
 if(!sameJson(body.scope?.tables,c.tables)||body.scope?.target!==PRODUCTION_DATABASE_NAME)throw refuse('retained_contract_incompatible',{pin:'scope_tables'});
 validateTerminalFence(body.fence,c.tables);
 // the anchored private report, in both directions, over HASHED fields (not the outer booleans alone)
 let report;try{report=JSON.parse(fs.readFileSync(reportFile,'utf8'));}catch{throw refuse('retained_report_unreadable');}
 if(!report?.evidence||evidenceSha256(report.evidence)!==report.evidenceSha256||report.evidenceSha256!==acceptedEvidenceSha256)throw refuse('retained_report_mismatch',{direction:'report_to_accepted'});
 const ev=report.evidence,m=(reason,field)=>refuse(reason,{field});
 if(report.passed!==true||report.ok!==true)throw m('retained_report_mismatch','outer_flags');
 const gate=ev.eligibility;
 if(!gate||gate.v1Passed!==true||gate.ok!==true||gate.parityPassed!==true||gate.groundingComplete!==true||gate.readerUnserved!==0)throw m('retained_report_mismatch','eligibility');
 if(ev.retention?.status!=='staged'||ev.retention?.contract!==RETAINED_CONTRACT||ev.retention?.manifestBodySha256!==bodySha||ev.retention?.fileSha256!==body.file.sha256||ev.retention?.bytes!==body.file.bytes)throw m('retained_report_mismatch','retention');
 if(ev.pins?.operatorSha256!==body.pins.operatorSha256||ev.pins?.tree!==body.pins.tree||ev.pins?.commit!==body.pins.commit||!sameJson(ev.pins?.migrationsIdentity,body.schema.migrationsIdentity)||ev.pins?.schemaVersion!==body.schema.version)throw m('retained_report_mismatch','pins');
 if(ev.harnessVersion!==body.scope.harnessVersion||ev.reportVersion!==body.scope.reportVersion)throw m('retained_report_mismatch','versions');
 if(!HEX64.test(body.groundedWitnessRecordsSha256??'')||ev.grounding?.records?.sha256!==body.groundedWitnessRecordsSha256)throw m('retained_report_mismatch','grounded_records');
 if(ev.o2?.baselineFileSha256!==body.o2?.baselineFileSha256||ev.o2?.factsFileSha256!==body.o2?.factsFileSha256)throw m('retained_report_mismatch','o2');
 if(!sameJson(ev.fences?.afterGrounding,summaryOf(body.fence)))throw m('retained_report_mismatch','terminal_fence');
 return {body,manifestBodySha256:bodySha,evidenceSha256:envelope.evidenceSha256,fileSha256:body.file.sha256,directory:abs};
}

const queryRows=async(db,text,params=[])=>(await db.prepare(text).bind(...params).all()).results;
// The finalized SQLite must actually be the state the manifest names: schema objects, every per-table row count and both terminal revision maps.
export async function checkReplicaAgainstManifest(db,body){
 if(schemaObjectsDigest(await queryRows(db,schemaObjectsSql))!==body.schema.objectsSha256)throw refuse('retained_terminal_mismatch',{what:'schema'});
 // the singleton authority/owner markers are outside EXTRACT_TABLES: the replica's actual rows must equal the terminal marker digest too (same-count generation changes)
 if((await readMarkers(db)).markersDigest!==body.fence.markersDigest)throw refuse('retained_terminal_mismatch',{what:'markers'});
 for(const spec of EXTRACT_TABLES){
  const [{n}]=await queryRows(db,'SELECT COUNT(*) AS n FROM '+spec.name+(spec.where?' WHERE '+spec.where:''));
  if(n!==body.fence.counts[spec.name])throw refuse('retained_terminal_mismatch',{what:'count',table:spec.name});
 }
 const maps={person:{},film:{}};
 for(const row of await queryRows(db,"SELECT kind,id,revision FROM canonical_revision WHERE kind IN ('person','film')"))maps[row.kind][row.id]=row.revision;
 if(revisionMapDigest(maps.person)!==body.fence.personDigest||revisionMapDigest(maps.film)!==body.fence.filmDigest)throw refuse('retained_terminal_mismatch',{what:'revisions'});
}

// A separate, private, fresh, writable copy; the retained original is never opened for writing. The directory is created by THIS call (refused when it already exists) and removed again on any failure.
export async function openWorkingCopy({dir,workDir,onCopied=()=>{},...verifyArgs}){
 const retained=verifyRetained({dir,...verifyArgs});
 const abs=path.resolve(workDir);
 const unsafe=reason=>refuse(reason);
 try{assertNoSymlinkComponents(abs,'working_copy_path_symlink');}catch(error){throw unsafe(error.reason??'working_copy_path_symlink');}
 if(fs.existsSync(abs)||(()=>{try{fs.lstatSync(abs);return true;}catch{return false;}})())throw unsafe('working_copy_dir_exists');
 if(insideRepository(abs))throw unsafe('working_copy_in_repository');
 if(pathsOverlap(abs,retained.directory)||(verifyArgs.reportFile&&pathsOverlap(abs,verifyArgs.reportFile)))throw unsafe('working_copy_dir_overlap');
 let parent;try{parent=fs.lstatSync(path.dirname(abs));}catch{throw unsafe('working_copy_parent_missing');}
 if(!parent.isDirectory()||parent.isSymbolicLink())throw unsafe('working_copy_parent_missing');
 try{fs.mkdirSync(abs,{mode:0o700});}catch{throw unsafe('working_copy_dir_exists');}
 try{
  const target=path.join(abs,'working.sqlite');
  fs.copyFileSync(path.join(retained.directory,RETAINED_NAMES.replica),target,fs.constants.COPYFILE_EXCL);
  fs.chmodSync(target,0o600);
  onCopied({file:target});
  if(sha256(fs.readFileSync(target))!==retained.fileSha256)throw refuse('retained_file_digest_mismatch',{step:'copy'});
  const db=d1Standin(target);
  await checkReplicaAgainstManifest(db,retained.body);
  // the closure refresh drops and restores the production writers' guard triggers around its writes, exactly as the runner does on its own replica
  const triggers=(await db.prepare("SELECT name,sql FROM sqlite_master WHERE type='trigger' ORDER BY name").bind().all()).results;
  // `reflected` is the fence the COPY actually reflects (the retained terminal fence at first); only a successful refresh advances it. The immutable manifest is never touched.
  return {...retained,file:target,workDir:abs,db,triggers,reflected:structuredClone(retained.body.fence),invalid:false};
 }catch(error){
  fs.rmSync(abs,{recursive:true,force:true});
  throw error;
 }
}
export function discardWorkingCopy(working){
 if(working?.workDir)fs.rmSync(working.workDir,{recursive:true,force:true});
 if(working)working.invalid=true;
}

// The causal delta since a reflected fence: appeared (new), increased (changed) and what must refuse. A previously present revision row that is missing or lower still refuses, exactly as the
// runner requires; legitimate retirement shows up as the changed revision of the merged/redirected entities, not as a vanished row.
export function causalDelta(reflectedFence,freshFence){
 const refusals=[];
 const appeared={persons:[],films:[]},increased={persons:[],films:[]};
 for(const kind of ['person','film']){
  const key=kind==='person'?'persons':'films';
  for(const [id,before] of Object.entries(reflectedFence.revisions[kind])){
   if(!Object.hasOwn(freshFence.revisions[kind],id))refusals.push({reason:'revision_vanished',kind,id});
   else if(freshFence.revisions[kind][id]<before)refusals.push({reason:'revision_regressed',kind,id});
   else if(freshFence.revisions[kind][id]>before)increased[key].push(id);
  }
  for(const id of Object.keys(freshFence.revisions[kind]))if(!Object.hasOwn(reflectedFence.revisions[kind],id))appeared[key].push(id);
 }
 const diff=fenceDiff(reflectedFence,freshFence);
 const personMarkersMoved=markerRowsMoved(reflectedFence,freshFence,PERSON_AUTHORITY_FENCE_MARKERS);
 return {appeared,increased,markersMoved:diff.markersMoved,personMarkersMoved,countsMoved:diff.countsMoved,refusals,moved:diff.moved};
}

// Refreshes the closure of everything that moved since the REFLECTED fence into the working copy with the runner's own reconcile (same closure rules and row-count equality). Canonical Person authority movement refuses and names the marker; schema_contract and other domains do not. `live` is a
// read-only binding. A refresh that fails leaves a possibly partial copy: it is discarded and can never be used or refreshed again; a validated copy needs a fresh verified copy. A successful
// refresh advances `reflected` to the converged fence, so a later regression is judged against what the copy really holds.
export async function refreshWorkingCopy({live,working,freshFence,now,observe,budget=null,reason='retained_delta_moved'}){
 if(working.invalid)throw refuse('working_copy_invalid');
 try{
  const delta=causalDelta(working.reflected,freshFence);
  if(delta.refusals.length)throw refuse(delta.refusals[0].reason,{refusals:delta.refusals.slice(0,20),count:delta.refusals.length});
  if(delta.personMarkersMoved.length)throw refuse('retained_authority_moved',{markers:delta.personMarkersMoved});
  const out=await reconcileReplica({live,replica:{db:working.db,file:working.file,triggers:working.triggers},before:working.reflected,after:freshFence,reason,...(now?{now}:{}),...(observe?{observe}:{}),budget,authorityMarkerKeys:PERSON_AUTHORITY_FENCE_MARKERS});
  working.reflected=structuredClone(out.fence);
  return {delta,fence:out.fence,rounds:out.rounds,touched:out.touched,changed:out.changed};
 }catch(error){
  discardWorkingCopy(working);
  throw error;
 }
}
export {schemaObjectsDigest};
