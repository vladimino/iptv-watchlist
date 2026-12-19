// AIR-888 (ADR 0245 node P8, offline preparation). DORMANT: nothing in the Worker, the runner, a route, a script or an MCP tool imports this module. It performs no production read or write
// by itself; every database handle and every writer is injected by a caller that holds an owner GO. It is the operator protocol that P8 (shadow backfill and incremental reconciliation) will run.
// Contract: docs/reference/data/prediction-shadow-backfill.md. Closure and journal contract it consumes: docs/reference/data/prediction-migration-control-contract.md (P18).
//
// What it holds
//   1. Readiness checks, the VERIFIED snapshot token (activation, baselines, counters, modes, identity read-set pin, source inventory pin) and the exact operation binding
//      (token + manifest digest + balanced reviewed counts + scoped limits). There is no separate approval-signing mechanism: the owner GO names the binding digest.
//   2. The two owner GO envelopes as data: ENABLE (L2) and the bounded shadow write (L3). Neither is requested, signed or run here.
//   3. Journal consumption: complete commit groups only, each validated (marker, event identity, digests, commit head, applied-stream order) BEFORE it is applied or acknowledged; the ack is persisted
//      atomically with the apply, guarded by the exact control row and compare-and-swapped on the previous full state (position, binding, baseline receipt, coverage stamp). The scan-based `catchUp` of change capture is NOT used.
//
// What it does not hold (stated, not hidden): the legacy-holder loader, the lease-free import writer and the persistent ack table. `apply` and `ledger` are interfaces here; the loader's inventory
// identity is only PINNED (an input digest), never produced or verified here.
import {digestOf,passIdOf,startPass,advance,resumePass,readControl,readJournalPage,verifyCoverage,EVENT_TYPES,MAX_PAGE} from './prediction-migration-control.js';

export const SHADOW_BACKFILL_VERSION=2;
export class ShadowBackfillError extends Error{constructor(code,detail){super(code+(detail?': '+detail:''));this.name='ShadowBackfillError';this.code=code;}}
const failed=(code,detail)=>new ShadowBackfillError(code,detail);
const HEX64=/^[0-9a-f]{64}$/;
const nonNegInt=v=>Number.isInteger(v)&&v>=0;
const posInt=v=>Number.isInteger(v)&&v>=1;
const same=(a,b)=>digestOf(a)===digestOf(b);

// ---- 1. readiness, the verified token, the operation binding ---------------------------------------------------------------------------------------------------------------------------
// ENABLE is its own L2 operation and comes BEFORE the first snapshot. Before it: the control row is open, both markers are still `d1`, the journal is inactive and nothing has committed under a new authority.
export function enableReadiness(control){
 const reasons=[];
 if(!control||control.version===undefined)return {ready:false,reasons:['control_unread']};
 if(control.state!=='open')reasons.push('old_writers_not_open');
 if(control.modes.main!=='d1'||control.modes.aux!=='d1')reasons.push('authority_marker_not_d1');
 if(control.journalActive)reasons.push('journal_already_active');
 if(control.newCommits!==0)reasons.push('new_authority_already_committed');
 return {ready:reasons.length===0,reasons};
}
export function snapshotReadiness(control){
 const reasons=[];
 if(!control||control.version===undefined)return {ready:false,reasons:['control_unread']};
 if(!control.journalActive)reasons.push('journal_not_enabled');
 if(control.state!=='open')reasons.push('old_writers_not_open');
 if(control.newCommits!==0)reasons.push('new_authority_already_committed');
 if(control.modes.main!=='d1'||control.modes.aux!=='d1')reasons.push('authority_marker_not_d1');
 for(const s of ['main','aux','recovery'])if(control.counters[s]<control.baselines[s])reasons.push('counter_behind_baseline:'+s);
 return {ready:reasons.length===0,reasons};
}
// The identity read-set the snapshot is about, pinned the same way P11 binds it (`parityBinding`): the addressed Films, their facts and every further chunk.
export const identityPinOf=control=>digestOf([control.identity.films,control.identity.facts,control.identityChunks]);
// `source` pins the legacy inventory the loader will read: its contract version and the digest of the inventory identity it was given. This module cannot verify it (the loader is a separate delivery);
// it makes a different inventory a different token and a different operation, never a resumable one.
export function snapshotToken(control,{source}={}){
 const r=snapshotReadiness(control);
 if(!r.ready)throw failed('snapshot_not_ready',r.reasons.join(','));
 if(!source||!posInt(source.loaderVersion)||!HEX64.test(source.inventoryDigest||''))throw failed('source_pin_required','loaderVersion and inventoryDigest of the legacy inventory');
 const body={version:SHADOW_BACKFILL_VERSION,passId:passIdOf(control),activatedSeq:control.activatedSeq,baselines:control.baselines,counters:control.counters,journalHigh:control.journalHigh,fenceEpoch:control.fenceEpoch,modes:control.modes,
  identityDigest:identityPinOf(control),source:{loaderVersion:source.loaderVersion,inventoryDigest:source.inventoryDigest}};
 return {...body,digest:digestOf(body)};
}
// A claimed digest is recomputed from its canonical body; a token that does not verify is never trusted, compared or resumed.
export function verifyToken(token){
 if(!token||typeof token!=='object'||typeof token.digest!=='string')throw failed('token_invalid','missing');
 const {digest,...body}=token;
 if(body.version!==SHADOW_BACKFILL_VERSION||digestOf(body)!==digest)throw failed('token_invalid','digest does not match the body');
 return token;
}
export const sameToken=(a,b)=>{try{return verifyToken(a).digest===verifyToken(b).digest;}catch{return false;}};
// The fresh control read must still be the one the token was taken on: same activation, baselines, modes and fence epoch (a fence and reopen in between changes the epoch), counters never behind.
export function tokenProblems(token,control){
 const out=[];
 if(passIdOf(control)!==token.passId)out.push('pass_identity_changed');
 if(control.activatedSeq!==token.activatedSeq||!same(control.baselines,token.baselines))out.push('activation_changed');
 if(!same(control.modes,token.modes))out.push('authority_modes_changed');
 if(control.fenceEpoch!==token.fenceEpoch)out.push('fence_epoch_changed');
 for(const s of ['main','aux','recovery'])if(control.counters[s]<token.counters[s])out.push('counter_behind_token:'+s);
 if(control.journalHigh<token.journalHigh)out.push('journal_behind_token');
 return out;
}
// The delta the incremental reconciliation owes after a snapshot: everything committed in the three streams after the token's counters (each commit is one journal group).
export const deltaSince=(token,control)=>({main:control.counters.main-token.counters.main,aux:control.counters.aux-token.counters.aux,recovery:control.counters.recovery-token.counters.recovery,journalSeq:control.journalHigh-token.journalHigh});

// The exact immutable operation an owner GO names: the verified token, the manifest digest of the reviewed dry run, the reviewed accounting (nothing unaccounted) and the scoped limits of the pass.
// Limits: `pageLimit` (rows per physical journal read) and `maxPages` (PHYSICAL journal read pages of one pass: the holdpoint scope; a legal group larger than a page needs a budget that covers it, the pass never splits it)
// are required. Optional: `maxGroupRows` and `maxGroupBytes` (a group beyond them is refused WHILE it is being read, never split or truncated), `maxWriteStatements` (the apply + ack statements of ONE write batch only:
// reads, coverage steps and the apply planning are accounted separately in the report) and `coverageSteps` (coverage reads at the close; the effective value is bound into the digest, default 4).
// Every acknowledgement batch (initial, apply + ack, coverage-only) carries exactly these statements (exact-control guard, compare-and-swap, write): a structural minimum of any write allowance, not a product cap.
export const ACK_BATCH_STATEMENTS=3;
const COUNT_KEYS=['films','inventoried','recorded','unaccounted','fenced','unavailable'];
const LIMIT_KEYS=['pageLimit','maxPages','maxGroupRows','maxGroupBytes','maxWriteStatements','coverageSteps'];
export const DEFAULT_COVERAGE_STEPS=4;
// The P4 corpus accounting (`reconcileCorpus`): `unaccounted` is |inventoried - recorded| plus every key recorded more than once, and the known rows of an unavailable Film also count as unaccounted. A write scope
// therefore needs unaccounted === 0, which means inventoried === recorded; fenced rows are records (a subset of recorded) and an unavailable Film holds no unrecorded row. An asserted zero alone is not accepted.
export function countsProblem(counts){
 if(!counts||typeof counts!=='object'||COUNT_KEYS.some(k=>!nonNegInt(counts[k])))return 'counts_required';
 if(counts.unaccounted!==0)return 'counts_unaccounted';
 if(counts.inventoried!==counts.recorded||counts.fenced>counts.recorded||counts.unavailable>counts.films||(counts.films===0&&counts.inventoried>0))return 'counts_unbalanced';
 return null;
}
function normalizeLimits(limits){
 if(!limits||!Number.isInteger(limits.pageLimit)||limits.pageLimit<2||limits.pageLimit>MAX_PAGE||!posInt(limits.maxPages))throw failed('limits_required','pageLimit 2..'+MAX_PAGE+' and maxPages >= 1');
 if(limits.maxStatements!==undefined)throw failed('limits_invalid','maxStatements is now maxWriteStatements: it bounds one apply+ack write batch only');
 for(const k of Object.keys(limits))if(!LIMIT_KEYS.includes(k))throw failed('limits_invalid','unknown limit '+k);
 for(const k of ['maxGroupRows','maxGroupBytes','maxWriteStatements','coverageSteps'])if(limits[k]!==undefined&&!posInt(limits[k]))throw failed('limits_invalid',k);
 if(limits.maxWriteStatements!==undefined&&limits.maxWriteStatements<ACK_BATCH_STATEMENTS)throw failed('limits_invalid','maxWriteStatements must be at least '+ACK_BATCH_STATEMENTS+': the mandatory guard, compare-and-swap and write of one acknowledgement batch (the initial and the coverage-only batches carry no apply statement)');
 return {...limits,coverageSteps:limits.coverageSteps??DEFAULT_COVERAGE_STEPS};
}
export function operationBinding({token,manifestDigest,counts,limits}){
 verifyToken(token);
 if(!HEX64.test(manifestDigest||''))throw failed('manifest_digest_required','the exact dry-run manifest digest');
 const problem=countsProblem(counts);
 if(problem)throw failed(problem,problem==='counts_required'?'films, inventoried, recorded, unaccounted, fenced and unavailable of the reviewed dry run':'the reviewed accounting must balance: unaccounted 0, inventoried = recorded, fenced <= recorded, unavailable <= films');
 const body={version:SHADOW_BACKFILL_VERSION,token,manifestDigest,counts:{...counts},limits:normalizeLimits(limits)};
 return {...body,digest:digestOf(body)};
}
export function verifyOperation(operation){
 if(!operation||typeof operation!=='object'||typeof operation.digest!=='string')throw failed('operation_required','a verified operation binding');
 const {digest,...body}=operation;
 const rebuilt=operationBinding({token:body.token,manifestDigest:body.manifestDigest,counts:body.counts,limits:body.limits});
 if(rebuilt.digest!==digest)throw failed('operation_invalid','digest does not match the body');
 return operation;
}
// The typed baseline receipt: the integration contract the future G1 (historical import) and G3 (legacy loader) deliveries must supply once the initial snapshot is durably complete. It binds the exact
// operation and the MEASURED counts of the completed baseline, which must equal the reviewed counts and balance. It is data, not a signature: this module recomputes and compares, it does not trust a bare string.
export function baselineReceiptOf({operation,counts}){
 verifyOperation(operation);
 const problem=countsProblem(counts);
 if(problem)throw failed('baseline_receipt_invalid','measured counts: '+problem);
 if(!same(counts,operation.counts))throw failed('baseline_receipt_invalid','the completed baseline counts differ from the reviewed operation counts');
 const body={version:SHADOW_BACKFILL_VERSION,kind:'prediction_p8_baseline_receipt',operationDigest:operation.digest,manifestDigest:operation.manifestDigest,counts:{...counts}};
 return {...body,digest:digestOf(body)};
}
export function verifyBaselineReceipt(receipt,operation){
 if(!receipt||typeof receipt!=='object'||typeof receipt.digest!=='string'||!receipt.counts)throw failed('baseline_not_established','a typed baseline receipt of the completed initial snapshot');
 const rebuilt=baselineReceiptOf({operation,counts:receipt.counts});
 if(!same(receipt,rebuilt))throw failed('baseline_receipt_invalid','the receipt does not bind this operation and its reviewed counts');
 return receipt;
}
// The receipt digest an acknowledgement of this operation must carry (checked on resume against the stored one).
export const expectedReceiptDigest=operation=>baselineReceiptOf({operation,counts:operation.counts}).digest;

// ---- 2. the owner GO envelopes (data only) ---------------------------------------------------------------------------------------------------------------------------------------------------
const FORBIDDEN=Object.freeze(['model_call','tmdb_call','epg_or_discovery_sync','flag_change','scheduled_task_change','access_change','lease_reset','automatic_retry','old_authority_write','marker_flip','fence','journal_disable','r2_write']);
export function enableEnvelope({control,limits={}}){
 const r=enableReadiness(control);
 return {kind:'prediction_p8_enable',level:'L2',version:SHADOW_BACKFILL_VERSION,preconditions:{ready:r.ready,reasons:r.reasons,observed:{state:control.state,modes:control.modes,counters:control.counters,journalHigh:control.journalHigh,fenceEpoch:control.fenceEpoch}},
  action:'set journal_active=1 with activated_seq and the three baselines, in one operation, with a read-back of the control row',
  drain:'the old writers are instrumented and journal from the first batch after the flip; a batch prepared before ENABLE fails its observed-bit CAS and retries (the S2 contract); no writer drain is required, no fence is taken',
  holdpoints:['owner GO naming this operation and the observed control row','read-back of journal_active, activated_seq and baselines equal to the plan','no P8 snapshot before the read-back'],
  stop:['any precondition reason','read-back differs from the plan'],limits,forbidden:[...FORBIDDEN,'snapshot','backfill']};
}
export function shadowWriteEnvelope(input){
 const operation=operationBinding(input);
 return {kind:'prediction_p8_shadow_write',level:'L3',version:SHADOW_BACKFILL_VERSION,operation,bindingDigest:operation.digest,
  action:'insert shadow rows (versions, generations, pointers, lineage, reconciliation, retry, recovery-intent mapping) beside the legacy authority, one Film at a time, then consume the journal since the activation with persisted acknowledgements',
  holdpoints:['owner GO naming the binding digest (token, manifest, reviewed counts, scoped limits)','dry-run counts reviewed: unaccounted zero, inventoried equal to recorded, fenced and unavailable reported','typed baseline receipt of the completed initial snapshot binding this exact operation and its counts','per-Film guarded batch only; a refusal stops that Film, never the pass silently','stop after the first unexpected refusal class; resume from the ledger, never from a timestamp'],
  stop:['pass_identity_changed','fence_epoch_changed','binding_mismatch','stale_coverage','a refused guard other than an expected pointer move','ledger_behind_checkpoint','binding_changed','ack_changed','generation_out_of_order','ack_unknown','owner stop'],forbidden:[...FORBIDDEN]};
}

// ---- 3. journal groups: validated BEFORE they are applied or acknowledged --------------------------------------------------------------------------------------------------------------------
const rowBearing=ev=>ev&&typeof ev==='object'&&ev.row&&typeof ev.row==='object'&&!Array.isArray(ev.row);
// One journal row against the producer contract of P18 (`eventsOf`): the typed identity fields, the exact evidence shape, the event key derived from them, and the content digest.
function verifyRow(row){
 let evidence;
 try{evidence=JSON.parse(row.evidenceJson);}catch{throw failed('evidence_unreadable','seq '+row.seq);}
 if(row.kind==='commit'){
  if(row.family!=='commit'||row.eventKey!==row.commitId+'#commit'||evidence?.commitId!==row.commitId||Object.keys(evidence).length!==1)throw failed('commit_marker_mismatch',row.commitId);
  if(row.evidenceDigest!==digestOf({commitId:row.commitId}))throw failed('commit_marker_digest',row.commitId);
  return evidence;
 }
 const type=EVENT_TYPES[row.family];
 if(!type||!['added','changed','removed'].includes(row.kind))throw failed('event_unknown','seq '+row.seq+' '+row.family+'/'+row.kind);
 if(!evidence||typeof evidence!=='object'||type.identity.some(f=>evidence[f]===undefined))throw failed('event_identity_missing','seq '+row.seq+' '+row.family);
 const allowed=new Set([...type.identity,'row','ref','contentSha256']);
 if(Object.keys(evidence).some(k=>!allowed.has(k)))throw failed('evidence_shape','seq '+row.seq);
 let content=digestOf(null);
 if(type.content&&row.kind!=='removed'){
  const hasRow=rowBearing(evidence),hasRef=typeof evidence.ref==='string'&&evidence.ref&&typeof evidence.contentSha256==='string'&&evidence.contentSha256;
  if(!!hasRow===!!hasRef)throw failed('evidence_shape','seq '+row.seq+': exactly one of row or ref');
  content=hasRow?digestOf(evidence.row):evidence.contentSha256;
 }else if(evidence.row!==undefined||evidence.ref!==undefined)throw failed('evidence_shape','seq '+row.seq+': content on a family without content');
 if(content!==row.evidenceDigest)throw failed('evidence_digest_mismatch','seq '+row.seq+' '+row.family);
 if(digestOf({family:row.family,kind:row.kind,evidence})!==row.eventKey)throw failed('event_key_mismatch','seq '+row.seq+' '+row.family);
 return evidence;
}
// Reassembles the long fields the S2 producer split across sibling events (`<field>`, `<field>_piece`, `<field>_pieces`). The piece indices of one logical event must be exactly 0..n-1 in journal order.
function reassemble(events,commitId){
 const out=[],open=new Map();
 for(const ev of events){
  const row=ev.evidence.row;
  const field=rowBearing(ev.evidence)?Object.keys(row).find(k=>k.endsWith('_pieces')&&Object.hasOwn(row,k.slice(0,-1))):null;
  if(!field){out.push(ev);continue;}
  const name=field.slice(0,-'_pieces'.length),indexKey=name+'_piece',count=row[field],index=row[indexKey];
  if(!Number.isInteger(count)||count<2||!Number.isInteger(index)||index<0||index>=count||typeof row[name]!=='string')throw failed('incomplete_group',commitId+': piece fields of '+name);
  const {[name]:_t,[indexKey]:_i,[field]:_c,...rest}=row;
  const key=digestOf({family:ev.family,kind:ev.kind,identity:{...ev.evidence,row:undefined},rest,name});
  if(!open.has(key)){const slot={pieces:[],count,ev,name};open.set(key,slot);out.push(slot);}
  const slot=open.get(key);
  if(slot.count!==count)throw failed('incomplete_group',commitId+': piece count disagrees in '+name);
  if(slot.pieces.length!==index)throw failed('incomplete_group',commitId+': piece '+index+' of '+name+' out of order or missing');
  slot.pieces.push(row[name]);
 }
 return out.map(item=>{
  if(!item.pieces)return item;
  if(item.pieces.length!==item.count)throw failed('incomplete_group',commitId+': '+item.name+' has '+item.pieces.length+' of '+item.count+' pieces');
  const row={...item.ev.evidence.row};
  delete row[item.name+'_piece'];delete row[item.name+'_pieces'];row[item.name]=item.pieces.join('');
  return {...item.ev,evidence:{...item.ev.evidence,row},pieces:item.count};
 });
}
// rows: contiguous journal rows from a group boundary. Returns the COMPLETE groups that validated, the unfinished tail (never applied) and the FIRST refusal (a group that did not validate and everything
// after it is not returned: groups before it stay valid and acknowledgeable). `raw` is the original ordinary event list of the group (before piece reassembly): the commit head is checked against it.
export function groupsOfRows(rows){
 const groups=[];let current=null,refusal=null;
 const refuse=(commitId,error)=>{refusal={commitId,code:error.code||'group_invalid',detail:String(error.message||error).slice(0,200)};};
 for(const row of rows){
  if(!current)current={commitId:row.commitId,raw:[],firstSeq:row.seq,bad:null};
  if(row.commitId!==current.commitId){refuse(current.commitId,failed('incomplete_group','rows of '+current.commitId+' interleaved with '+row.commitId));current=null;break;}
  try{
   const evidence=verifyRow(row);
   if(row.kind==='commit'){
    const events=reassemble(current.raw,current.commitId);
    groups.push({commitId:current.commitId,firstSeq:current.firstSeq,lastSeq:row.seq,rows:current.raw.length+1,events,raw:current.raw});current=null;continue;
   }
   current.raw.push({seq:row.seq,family:row.family,kind:row.kind,eventKey:row.eventKey,evidence,evidenceDigest:row.evidenceDigest});
  }catch(error){refuse(current.commitId,error);current=null;break;}
 }
 return {groups,tail:current?{commitId:current.commitId,rows:current.raw.length}:null,refusal};
}
// The commit head (P18) of a validated group: stream, generation, event count and the group digest the producer wrote BEFORE the source mutation.
export const groupDigestOf=raw=>digestOf(raw.map(e=>[e.family,e.kind,e.eventKey]).sort());
// `verified` is the coverage checkpoint: independent journal evidence, NOT applied progress. `applied` (optional only for a unit check; the consumer always passes it) is the applied generation per stream: the group
// must be exactly the next one, so a later group whose predecessor is missing from the consumed prefix is refused.
export function headProblem(group,head,verified,applied){
 if(!head)return 'commit_head_missing';
 if(Number(head.event_count)!==group.raw.length)return 'group_incomplete';
 if(head.group_digest!==groupDigestOf(group.raw))return 'group_digest_mismatch';
 if(!(head.stream in verified))return 'stream_unknown';
 if(Number(head.generation)>verified[head.stream])return 'generation_not_verified';
 if(applied&&Number(head.generation)!==applied[head.stream]+1)return 'generation_out_of_order';
 return null;
}

// ---- 4. the ack ledger interface and the proposed minimum shape ------------------------------------------------------------------------------------------------------------------------
// `ledger.read(passId)` -> the durably persisted row OF THAT ACTIVATION {passId,appliedSeq,lastCommitId,applied:{main,aux,recovery},bindingDigest,baselineReceipt,coverage} or null (a keyed read; other activations are never returned). `ledger.commit(statements,ack,previous)` persists the apply statements AND
// the ack in ONE atomic batch. One row per activation (`pass_id` is derived from the activation), one binding, one baseline receipt, an exact compare-and-swap on the whole previous state. The shape below is the PROPOSED
// minimum, proven on the real schema in the test by loading the staged candidate file; no migration number is reserved and nothing is applied. It is retired with the journal.
// The carrier DDL is the unnumbered migration candidate migrations/staged/prediction-shadow-ack.sql (AIR-924): one row per activation, applied counters in the SAME row, no second table. It is not applied here.
export const coverageStampOf=coverage=>coverage?digestOf(coverage):'';
// The full persisted state of an acknowledgement as one comparable value: position, binding, baseline receipt and the canonical coverage stamp.
const vectorOf=a=>({main:a?.main,aux:a?.aux,recovery:a?.recovery});
const stateOf=r=>r?{passId:r.passId,appliedSeq:r.appliedSeq,lastCommitId:r.lastCommitId??null,applied:vectorOf(r.applied),bindingDigest:r.bindingDigest,baselineReceipt:r.baselineReceipt,coverage:coverageStampOf(r.coverage)}:null;
const KEYS=['main','aux','recovery'];
const vectorProblem=a=>['main','aux','recovery'].some(k=>!Number.isSafeInteger(a?.[k])||a[k]<0)?'applied_vector_invalid':null;
// The batch guard is the EXACT control row of the token (activation, baselines, epoch, both modes, no new-authority commit), not merely open and active: a fence and reopen between the read and the batch
// moves the epoch, so the batch refuses. The previous state is compared in FULL (pass, sequence, commit id, binding, baseline receipt, coverage stamp), so a stale update at the same sequence cannot overwrite
// progress; a first ack requires that no row exists.
export function ackStatements({previous,next,operation,baselineReceipt,coverage,at}){
 const t=operation.token;
 const guard=['UPDATE prediction_domain_cas SET ok=(SELECT COUNT(*) FROM prediction_migration_control WHERE id=1 AND state=\'open\' AND journal_active=1 AND activated_seq=? AND main_gen0=? AND aux_gen0=? AND recovery_rev0=? AND fence_epoch=? AND new_commits=0 AND (SELECT mode FROM prediction_domain_authority WHERE id=1)=? AND (SELECT mode FROM prediction_aux_authority WHERE id=1)=?) WHERE id=1',
  [t.activatedSeq,t.baselines.main,t.baselines.aux,t.baselines.recovery,t.fenceEpoch,t.modes.main,t.modes.aux]];
 if(vectorProblem(next.applied))throw failed('applied_vector_invalid','the acknowledgement must carry the applied generation of every stream');
 if(next.passId!==t.passId||(previous&&previous.passId!==t.passId))throw failed('ack_transition_invalid','the acknowledgement must carry the exact pass identity of the operation');
 const na=next.applied;
 if(!previous){ // the initial acknowledgement is exactly the activation point of the bound pass: no commit marker, the baselines, no coverage
  if(next.appliedSeq!==t.activatedSeq||next.lastCommitId!=null||coverage||KEYS.some(k=>na[k]!==t.baselines[k]))throw failed('ack_transition_invalid','the initial acknowledgement must be the activation point with a null commit marker, the exact baselines and no coverage');
 }else{
  const pa0=previous.applied,same0=previous.appliedSeq===next.appliedSeq&&(previous.lastCommitId??null)===(next.lastCommitId??null)&&KEYS.every(k=>pa0[k]===na[k]);
  const adv0=next.appliedSeq>previous.appliedSeq&&next.lastCommitId!=null&&KEYS.every(k=>na[k]>=pa0[k])&&KEYS.some(k=>na[k]>pa0[k]);
  if(!same0&&!adv0)throw failed('ack_transition_invalid','an update must be coverage-only (same position, marker and every counter) or an advance (larger position with a commit marker and applied progress)');
 }
 const coverageJson=coverage?JSON.stringify(coverage):null,stamp=coverageStampOf(coverage);
 if(previous){
  if(typeof previous.baselineReceipt!=='string')throw failed('previous_ack_incomplete','the previous acknowledgement must carry its baseline receipt and coverage');
  if(vectorProblem(previous.applied))throw failed('previous_ack_incomplete','the previous acknowledgement must carry its applied vector');
  const pa=previous.applied,old=[previous.passId,previous.appliedSeq,previous.lastCommitId??'',pa.main,pa.aux,pa.recovery,operation.digest,previous.baselineReceipt,coverageStampOf(previous.coverage)];
  return [guard,
   ['UPDATE prediction_domain_cas SET ok=(SELECT COUNT(*) FROM prediction_shadow_ack WHERE pass_id=? AND applied_seq=? AND IFNULL(last_commit_id,\'\')=? AND applied_main=? AND applied_aux=? AND applied_recovery=? AND binding_digest=? AND baseline_receipt=? AND coverage_stamp=?) WHERE id=1',old],
   ['UPDATE prediction_shadow_ack SET applied_seq=?,last_commit_id=?,applied_main=?,applied_aux=?,applied_recovery=?,coverage_json=?,coverage_stamp=?,updated_at=? WHERE pass_id=? AND applied_seq=? AND IFNULL(last_commit_id,\'\')=? AND applied_main=? AND applied_aux=? AND applied_recovery=? AND binding_digest=? AND baseline_receipt=? AND coverage_stamp=?',
    [next.appliedSeq,next.lastCommitId,na.main,na.aux,na.recovery,coverageJson,stamp,at,previous.passId,previous.appliedSeq,previous.lastCommitId??'',pa.main,pa.aux,pa.recovery,operation.digest,previous.baselineReceipt,coverageStampOf(previous.coverage)]]];
 }
 return [guard,
  ['UPDATE prediction_domain_cas SET ok=(SELECT 1-COUNT(*) FROM prediction_shadow_ack WHERE pass_id=?) WHERE id=1',[next.passId]],
  ['INSERT INTO prediction_shadow_ack(pass_id,applied_seq,last_commit_id,applied_main,applied_aux,applied_recovery,binding_digest,baseline_receipt,coverage_json,coverage_stamp,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',[next.passId,next.appliedSeq,next.lastCommitId,na.main,na.aux,na.recovery,operation.digest,baselineReceipt,coverageJson,stamp,at]]];
}

// ---- 5. one bounded consumption pass ---------------------------------------------------------------------------------------------------------------------------------------------------------
// Reads are accounted by category (control, journal, heads, coverage, applied vector); the injected ledger and writer are not metered here.
const metered=(db,acct)=>({prepare:q=>db.prepare(q),async batch(list){acct.reads[acct.cat]=(acct.reads[acct.cat]||0)+list.length;acct.batches++;return db.batch(list);}});
const enc=new TextEncoder();
const byteLen=s=>enc.encode(String(s??'')).length;
const HEADS_SQL='SELECT commit_id,stream,generation,group_digest,event_count FROM prediction_change_commit WHERE commit_id IN (SELECT value FROM json_each(?))';
export const APPLIED_SQL='SELECT c.stream AS stream,MAX(c.generation) AS g FROM prediction_change_commit c WHERE c.commit_id IN (SELECT commit_id FROM prediction_change_journal WHERE kind=\'commit\' AND seq<=?) GROUP BY c.stream';
// The applied generation per stream is PERSISTED in the acknowledgement row (AIR-924): the three counters move atomically with the apply statements, the sequence and the commit id under the one exact compare-and-swap, so a
// resume reads them in O(1). The earlier derivation (this aggregate over the whole acknowledged journal prefix) cost ~40 VM steps per acknowledged commit and read every journal row at or below the acknowledged
// sequence on EVERY resume (measured in tests/prediction-shadow-backfill.mjs); it stays only as the read-only AUDIT that cross-checks the persisted counters, never in the ordinary path. Because commit groups of one
// stream are strictly consecutive (UNIQUE stream+generation and the stream counter CAS), the next group of a stream must carry exactly applied + 1; a later group whose predecessor is missing from the consumed prefix
// is refused, whatever the coverage checkpoint (independent journal evidence, not applied progress) says.
export async function appliedVectorAudit(db,token,appliedSeq){
 const rows=(await db.prepare(APPLIED_SQL).bind(appliedSeq).all()).results;
 const out={...token.baselines};
 for(const r of rows)if(r.stream in out&&Number(r.g)>out[r.stream])out[r.stream]=Number(r.g);
 return out;
}
// Bounded keyed proof of the PERSISTED vector against independent evidence (no scan, no audit): no counter ahead of the live stream counters; at the activation point the vector is exactly the baselines and no commit is named;
// otherwise the named last commit must exist and its stream's counter must equal its generation. A corrupted or foreign vector is refused on resume, never trusted.
async function vectorProof(db,stored,control,token,acct){
 for(const k of KEYS)if(stored.applied[k]>control.counters[k])throw failed('applied_vector_invalid','the stored applied '+k+' counter is ahead of the live stream counter');
 if(stored.appliedSeq===token.activatedSeq){
  if(stored.lastCommitId!=null||KEYS.some(k=>stored.applied[k]!==token.baselines[k]))throw failed('applied_vector_invalid','the stored acknowledgement at the activation point must name no commit and carry exactly the baselines');
  return;
 }
 if(stored.lastCommitId==null)throw failed('applied_vector_invalid','the stored acknowledgement past the activation point names no commit');
 acct.cat='resumeProof';
 const [rows]=(await db.batch([db.prepare(HEADS_SQL).bind(JSON.stringify([stored.lastCommitId]))])).map(r=>r.results);
 const h=rows[0];
 if(!h||stored.applied[h.stream]!==Number(h.generation))throw failed('applied_vector_invalid','the stored vector does not match the generation of the named last commit');
}
// A page is read from the exact group cursor. Rows are retained only up to the open group: the work held at a time is the complete prefix plus the group being read. The limits are enforced WHILE reading (a page
// is a physical read, so a page's rows are always counted, but an oversized group is not retained beyond the limit and is refused, never split). The suffix after the last marker is discarded and re-read from the
// acknowledged cursor on the next iteration; its rows and bytes are counted every time they are returned.
async function readPrefix(db,cursor,limits,acct){
 const buf=[];let open=0,openBytes=0,lastMarker=-1,after=cursor,limited=null;
 for(;;){
  if(acct.readPages>=limits.maxPages)return {rows:buf.slice(0,lastMarker+1),limited:null,exhausted:true};
  acct.cat='journal';
  const page=await readJournalPage(db,{afterSeq:after,limit:limits.pageLimit});
  const sizes=page.rows.map(r=>byteLen(r.evidenceJson));
  acct.readPages++;acct.rowsRead+=page.rows.length;acct.bytesRead+=sizes.reduce((n,s)=>n+s,0);
  acct.peakRows=Math.max(acct.peakRows,buf.length+page.rows.length);
  for(let i=0;i<page.rows.length&&!limited;i++){
   const r=page.rows[i];open++;openBytes+=sizes[i];
   if(limits.maxGroupRows!==undefined&&open>limits.maxGroupRows)limited={limit:'maxGroupRows',measured:open,atLeast:true};
   else if(limits.maxGroupBytes!==undefined&&openBytes>limits.maxGroupBytes)limited={limit:'maxGroupBytes',measured:openBytes,atLeast:true};
   else{buf.push(r);if(r.kind==='commit'){lastMarker=buf.length-1;open=0;openBytes=0;}}
  }
  if(limited||lastMarker>=0)return {rows:buf.slice(0,lastMarker+1),limited,exhausted:false};
  if(!page.rows.length||!page.full)return {rows:[],limited:null,exhausted:false};
  after=page.nextSeq;
 }
}
// apply(groups, ctx) -> the statements (injected writer) that put the VALIDATED groups into the shadow rows idempotently by commit id; they travel in the same atomic batch as the ack.
// Returns {status, ack, report, coverage, control}. Statuses: `refused` (a group did not validate: the valid prefix before it IS applied and acknowledged), `resource_limited` (a limit refused a group while it was
// read, or a write batch; nothing of it applied), `holdpoint` (maxPages physical reads reached), `journal_moved` (the journal grew after the last read), `binding_changed` (the CLOSING read no longer matches the token, the
// control state or the stored acknowledgement, e.g. a fence and reopen: the acknowledged prefix is kept and nothing is certified), `coverage_unpersisted` (a coverage-only update provably did not land), `coverage_problem`,
// `coverage_incomplete` and `acknowledged_to_watermark` (acknowledged to the closing journal high-water with complete coverage that is persisted and bound to that read). It never claims cutover readiness and never retries.
// `baselineReceipt` is the typed receipt of the completed initial snapshot (`baselineReceiptOf`); it is required until the first acknowledgement exists. The first acknowledgement is written at the activation point
// (no commit yet) as soon as the baseline is established, so a journal with no change after activation resumes and closes without a baseline question.
export async function consumeJournal({db:rawDb,ledger,apply,operation,baselineReceipt=null,initialGuard=[],now=()=>new Date().toISOString()}){
 verifyOperation(operation);
 const token=operation.token,limits=operation.limits,{pageLimit}=limits;
 if(typeof apply!=='function'||!ledger||typeof ledger.read!=='function'||typeof ledger.commit!=='function')throw failed('interfaces_required','apply and ledger');
 const acct={reads:{},batches:0,cat:'control',readPages:0,rowsRead:0,bytesRead:0,peakRows:0},db=metered(rawDb,acct);
 const report={readPages:0,appliedBatches:0,groups:0,events:0,rowsRead:0,bytesRead:0,peakRows:0,coverageSteps:0,applyStatements:0,ackStatements:0,reads:0,readsByCategory:{},batches:0,ledgerReads:0,resumedFrom:null,refusal:null,limited:null,bindingProblems:null,coveragePersist:null};
 let control=await readControl(db);
 const ready=snapshotReadiness(control),drift=tokenProblems(token,control);
 if(!ready.ready||drift.length)throw failed('not_ready',[...ready.reasons,...drift].join(','));
 const stored=await ledger.read(token.passId);report.ledgerReads++;
 const receipt=expectedReceiptDigest(operation);
 let cp=startPass(control),previous=null;
 if(stored){
  if(stored.bindingDigest!==operation.digest)throw failed('binding_mismatch','the stored acknowledgement belongs to another snapshot or manifest');
  cp=await resumePass(db,cp,control,stored);
  if(stored.baselineReceipt!==receipt)throw failed('baseline_receipt_mismatch','the stored baseline receipt is not the one of this operation');
  if(baselineReceipt)verifyBaselineReceipt(baselineReceipt,operation);
  const bad=vectorProblem(stored.applied)||(['main','aux','recovery'].some(k=>stored.applied[k]<token.baselines[k])?'applied_vector_invalid':null);
  if(bad)throw failed(bad,'the stored applied vector is missing, malformed or below the baselines');
  await vectorProof(db,stored,control,token,acct);
  previous=stored;
 }else{
  verifyBaselineReceipt(baselineReceipt,operation);
  const ack0={passId:cp.passId,appliedSeq:control.activatedSeq,lastCommitId:null,applied:{...token.baselines}};
  // `initialGuard`: caller-proven facts (the baseline recovery revision) that must still hold inside the very transaction that lands the first acknowledgement
  const sql0=[...initialGuard,...ackStatements({previous:null,next:ack0,operation,baselineReceipt:receipt,coverage:null,at:now()})];
  const res=await commitAck(ledger,sql0,{ack:ack0,previous:null,bindingDigest:operation.digest,receipt,coverage:null},report);
  if(!res.landed)throw res.error;
  report.ackStatements+=sql0.length;
  previous={...ack0,bindingDigest:operation.digest,baselineReceipt:receipt,coverage:undefined};
 }
 report.resumedFrom=cp.appliedSeq;
 const applied={...previous.applied};
 let coverageCp=previous.coverage??undefined,status=null,budgetHit=false;
 while(!status){
  const rd=await readPrefix(db,cp.afterSeq,limits,acct);
  if(rd.exhausted){budgetHit=true;break;}
  const rows=rd.rows;
  if(!rows.length){if(rd.limited){report.limited=rd.limited;status='resource_limited';}break;}
  acct.cat='control';
  control=await readControl(db);
  const drifted=tokenProblems(token,control);
  if(drifted.length)throw failed('not_ready',drifted.join(','));
  const parsed=groupsOfRows(rows);
  acct.cat='coverage';
  const coverage=await verifyCoverage(db,control,coverageCp,{limit:pageLimit});report.coverageSteps++;
  const heads=new Map();
  if(parsed.groups.length){
   acct.cat='heads';
   const [headRows]=(await db.batch([db.prepare(HEADS_SQL).bind(JSON.stringify(parsed.groups.map(g=>g.commitId)))])).map(r=>r.results);
   for(const h of headRows)heads.set(h.commit_id,h);
  }
  const valid=[],next={...applied};let refusal=parsed.refusal;
  for(const g of parsed.groups){
   const head=heads.get(g.commitId),problem=headProblem(g,head,coverage.checkpoint.verified,next);
   if(problem){refusal={commitId:g.commitId,code:problem,detail:coverage.problems.map(p=>p.stream+':'+p.code).join(',')};break;}
   next[head.stream]=Number(head.generation);valid.push(g);
  }
  if(!valid.length){report.refusal=refusal;status=refusal?'refused':null;break;}
  const statements=await apply(valid,{passId:cp.passId,fromSeq:cp.appliedSeq});
  if(!Array.isArray(statements))throw failed('apply_contract','apply must return statements');
  const last=valid[valid.length-1],ack={passId:cp.passId,appliedSeq:last.lastSeq,lastCommitId:last.commitId,applied:{...next}};
  const ackSql=ackStatements({previous,next:ack,operation,baselineReceipt:receipt,coverage:coverage.checkpoint,at:now()});
  if(limits.maxWriteStatements!==undefined&&statements.length+ackSql.length>limits.maxWriteStatements){report.limited={limit:'maxWriteStatements',measured:statements.length+ackSql.length};status='resource_limited';break;}
  const res=await commitAck(ledger,[...statements,...ackSql],{ack,previous,bindingDigest:operation.digest,receipt,coverage:coverage.checkpoint},report);
  if(!res.landed)throw res.error;
  const acked=rows.filter(r=>r.seq<=last.lastSeq);
  cp=advance(cp,{afterSeq:cp.afterSeq,rows:acked,nextSeq:last.lastSeq,boundary:true,full:false},ack);
  previous={...ack,bindingDigest:operation.digest,baselineReceipt:receipt,coverage:coverage.checkpoint};coverageCp=coverage.checkpoint;Object.assign(applied,next);
  report.appliedBatches++;report.groups+=valid.length;report.events+=valid.reduce((n,g)=>n+g.events.length,0);report.applyStatements+=statements.length;report.ackStatements+=ackSql.length;
  if(refusal){report.refusal=refusal;status='refused';}
  else if(rd.limited){report.limited=rd.limited;status='resource_limited';}
 }
 // closing: a FRESH read compared with the token, the control state and the stored acknowledgement, never the read a page started from. The acknowledged prefix is kept whatever it finds.
 acct.cat='control';
 const closing=await readControl(db);
 const latest=await ledger.read(token.passId);report.ledgerReads++;
 const problems=[...snapshotReadiness(closing).reasons,...tokenProblems(token,closing)];
 if(!same(stateOf(latest)??null,stateOf(previous)))problems.push('ack_changed');
 let cov=null,unpersisted=false;
 if(problems.length){report.bindingProblems=problems;if(!status)status='binding_changed';}
 else{
  acct.cat='coverage';
  cov=await verifyCoverage(db,closing,coverageCp,{limit:pageLimit});report.coverageSteps++;
  for(let i=1;i<limits.coverageSteps&&cov.ok&&!cov.complete;i++){cov=await verifyCoverage(db,closing,cov.checkpoint,{limit:pageLimit});report.coverageSteps++;}
  if(cov.checkpoint&&!same(cov.checkpoint,coverageCp??null)){
   const ack={passId:previous.passId,appliedSeq:previous.appliedSeq,lastCommitId:previous.lastCommitId,applied:{...previous.applied}};
   const ackSql=ackStatements({previous,next:ack,operation,baselineReceipt:receipt,coverage:cov.checkpoint,at:now()});
   const res=await commitAck(ledger,ackSql,{ack,previous,bindingDigest:operation.digest,receipt,coverage:cov.checkpoint},report);
   report.ackStatements+=ackSql.length;
   if(res.landed)previous={...previous,coverage:cov.checkpoint};
   else{unpersisted=true;report.coveragePersist={landed:false,error:String(res.error?.message||res.error).slice(0,120)};}
  }
  if(unpersisted&&!status)status='coverage_unpersisted';
  const acked=previous.appliedSeq;
  if(!status){
   if(budgetHit&&closing.journalHigh>acked)status='holdpoint';
   else if(closing.journalHigh>acked)status='journal_moved';
   else if(!cov.ok)status='coverage_problem';
   else if(!cov.complete)status='coverage_incomplete';
   else if(KEYS.some(k=>previous.applied[k]!==closing.counters[k]))status='applied_vector_mismatch'; // coverage is independent evidence and never a substitute for the applied vector
   else status='acknowledged_to_watermark';
  }
 }
 if(!status)status=budgetHit?'holdpoint':'journal_moved';
 report.readPages=acct.readPages;report.rowsRead=acct.rowsRead;report.bytesRead=acct.bytesRead;report.peakRows=acct.peakRows;
 report.readsByCategory=acct.reads;report.reads=Object.values(acct.reads).reduce((n,v)=>n+v,0);report.batches=acct.batches;
 return {status,cutoverReady:false,acknowledgedToWatermark:status==='acknowledged_to_watermark',checkpoint:cp,ack:{passId:previous.passId,appliedSeq:previous.appliedSeq,lastCommitId:previous.lastCommitId,applied:{...previous.applied}},report,coverage:cov,control:closing,binding:operation.digest};
}
// An ack batch whose receipt is unknown is NEVER retried: the stored row is read back and its FULL state (position, binding, baseline receipt, canonical coverage stamp) is compared with the exact new and the
// exact previous state. Equal to the new one: it landed. Equal to the previous one: it did not (`landed:false`, the caller decides; nothing is claimed persisted). Anything else, or an unreadable store, is
// `ack_unknown` and stops the pass.
async function commitAck(ledger,statements,{ack,previous,bindingDigest,receipt,coverage},report){
 try{await ledger.commit(statements,ack,previous);return {landed:true};}
 catch(error){
  let row;
  try{row=await ledger.read(ack.passId);report.ledgerReads++;}catch{throw failed('ack_unknown','the commit failed and the stored acknowledgement is unreadable: '+String(error?.message||error).slice(0,120));}
  const was=stateOf(row)??null,want=stateOf({...ack,bindingDigest,baselineReceipt:receipt,coverage});
  if(same(was,want))return {landed:true,recovered:true}; // the batch landed before the error: the acknowledgement is durable
  if(same(was,stateOf(previous)??null))return {landed:false,error};
  throw failed('ack_unknown','stored acknowledgement is neither the previous nor the new one');
 }
}
