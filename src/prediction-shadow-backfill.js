// AIR-888 (ADR 0245 node P8, offline preparation). DORMANT: nothing in the Worker, the runner, a route, a script or an MCP tool imports this module. It performs no production read or write
// by itself; every database handle and every writer is injected by a caller that holds an owner GO. It is the operator protocol that P8 (shadow backfill and incremental reconciliation) will run.
// Contract: docs/reference/data/prediction-shadow-backfill.md. Closure and journal contract it consumes: docs/reference/data/prediction-migration-control-contract.md (P18).
//
// What it holds
//   1. Readiness checks, the VERIFIED snapshot token (activation, baselines, counters, modes, identity read-set pin, source inventory pin) and the exact operation binding
//      (token + manifest digest + reviewed counts + scoped limits). There is no separate approval-signing mechanism: the owner GO names the binding digest.
//   2. The two owner GO envelopes as data: ENABLE (L2) and the bounded shadow write (L3). Neither is requested, signed or run here.
//   3. Journal consumption: complete commit groups only, each validated (marker, event identity, digests, commit head, stream continuity) BEFORE it is applied or acknowledged; the ack is persisted
//      atomically with the apply, guarded by the exact control row and compare-and-swapped on the previous full ack. The scan-based `catchUp` of change capture is NOT used.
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
// `pageLimit` and `maxPages` are the holdpoint scope; `maxGroupRows` and `maxStatements` are optional and, when set, REFUSE (never split) an oversized group or batch.
export function operationBinding({token,manifestDigest,counts,limits}){
 verifyToken(token);
 if(!HEX64.test(manifestDigest||''))throw failed('manifest_digest_required','the exact dry-run manifest digest');
 if(!counts||typeof counts!=='object'||['films','inventoried','recorded','unaccounted','fenced','unavailable'].some(k=>!nonNegInt(counts[k])))throw failed('counts_required','films, inventoried, recorded, unaccounted, fenced and unavailable of the reviewed dry run');
 if(counts.unaccounted!==0)throw failed('counts_unaccounted','a dry run with unaccounted entries is not reviewable for a write');
 if(!limits||!Number.isInteger(limits.pageLimit)||limits.pageLimit<2||limits.pageLimit>MAX_PAGE||!posInt(limits.maxPages))throw failed('limits_required','pageLimit 2..'+MAX_PAGE+' and maxPages >= 1');
 for(const k of ['maxGroupRows','maxStatements'])if(limits[k]!==undefined&&!posInt(limits[k]))throw failed('limits_invalid',k);
 const body={version:SHADOW_BACKFILL_VERSION,token,manifestDigest,counts,limits};
 return {...body,digest:digestOf(body)};
}
function verifyOperation(operation){
 if(!operation||typeof operation!=='object'||typeof operation.digest!=='string')throw failed('operation_required','a verified operation binding');
 const {digest,...body}=operation;
 const rebuilt=operationBinding({token:body.token,manifestDigest:body.manifestDigest,counts:body.counts,limits:body.limits});
 if(rebuilt.digest!==digest)throw failed('operation_invalid','digest does not match the body');
 return operation;
}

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
  holdpoints:['owner GO naming the binding digest (token, manifest, reviewed counts, scoped limits)','dry-run counts reviewed: unaccounted zero, fenced and unavailable reported','per-Film guarded batch only; a refusal stops that Film, never the pass silently','stop after the first unexpected refusal class; resume from the ledger, never from a timestamp'],
  stop:['pass_identity_changed','fence_epoch_changed','binding_mismatch','stale_coverage','a refused guard other than an expected pointer move','ledger_behind_checkpoint','owner stop'],forbidden:[...FORBIDDEN]};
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
export function headProblem(group,head,verified){
 if(!head)return 'commit_head_missing';
 if(Number(head.event_count)!==group.raw.length)return 'group_incomplete';
 if(head.group_digest!==groupDigestOf(group.raw))return 'group_digest_mismatch';
 if(!(head.stream in verified))return 'stream_unknown';
 if(Number(head.generation)>verified[head.stream])return 'generation_not_verified';
 return null;
}

// ---- 4. the ack ledger interface and the proposed minimum shape ------------------------------------------------------------------------------------------------------------------------
// `ledger.read()` -> the last durably persisted row {passId,appliedSeq,lastCommitId,bindingDigest,baselineReceipt,coverage} or null. `ledger.commit(statements,ack,previous)` persists the apply statements AND
// the ack in ONE atomic batch. The statement shape below is the PROPOSED minimum, proven on the real schema in the test with a table the TEST creates; no migration number is reserved and nothing is applied.
export const PROPOSED_ACK_DDL='CREATE TABLE prediction_shadow_ack (pass_id TEXT PRIMARY KEY, applied_seq INTEGER NOT NULL CHECK (applied_seq >= 0), last_commit_id TEXT, binding_digest TEXT NOT NULL, baseline_receipt TEXT NOT NULL, coverage_json TEXT, updated_at TEXT NOT NULL) STRICT;';
// The batch guard is the EXACT control row of the token (activation, baselines, epoch, both modes, no new-authority commit), not merely open and active: a fence and reopen between the read and the batch
// moves the epoch, so the batch refuses. The previous ack is compared in full (pass, sequence, commit id, binding); a first ack requires that no row exists.
export function ackStatements({previous,next,operation,baselineReceipt,coverage,at}){
 const t=operation.token;
 const guard=['UPDATE prediction_domain_cas SET ok=(SELECT COUNT(*) FROM prediction_migration_control WHERE id=1 AND state=\'open\' AND journal_active=1 AND activated_seq=? AND main_gen0=? AND aux_gen0=? AND recovery_rev0=? AND fence_epoch=? AND new_commits=0 AND (SELECT mode FROM prediction_domain_authority WHERE id=1)=? AND (SELECT mode FROM prediction_aux_authority WHERE id=1)=?) WHERE id=1',
  [t.activatedSeq,t.baselines.main,t.baselines.aux,t.baselines.recovery,t.fenceEpoch,t.modes.main,t.modes.aux]];
 const coverageJson=coverage?JSON.stringify(coverage):null;
 if(previous){
  return [guard,
   ['UPDATE prediction_domain_cas SET ok=(SELECT COUNT(*) FROM prediction_shadow_ack WHERE pass_id=? AND applied_seq=? AND IFNULL(last_commit_id,\'\')=? AND binding_digest=?) WHERE id=1',[previous.passId,previous.appliedSeq,previous.lastCommitId??'',operation.digest]],
   ['UPDATE prediction_shadow_ack SET applied_seq=?,last_commit_id=?,coverage_json=?,updated_at=? WHERE pass_id=? AND applied_seq=? AND binding_digest=?',[next.appliedSeq,next.lastCommitId,coverageJson,at,next.passId,previous.appliedSeq,operation.digest]]];
 }
 return [guard,
  ['UPDATE prediction_domain_cas SET ok=(SELECT 1-COUNT(*) FROM prediction_shadow_ack WHERE pass_id=?) WHERE id=1',[next.passId]],
  ['INSERT INTO prediction_shadow_ack(pass_id,applied_seq,last_commit_id,binding_digest,baseline_receipt,coverage_json,updated_at) VALUES (?,?,?,?,?,?,?)',[next.passId,next.appliedSeq,next.lastCommitId,operation.digest,baselineReceipt,coverageJson,at]]];
}

// ---- 5. one bounded consumption pass ---------------------------------------------------------------------------------------------------------------------------------------------------------
const metered=(db,acct)=>({prepare:q=>db.prepare(q),async batch(list){acct.reads+=list.length;acct.batches++;return db.batch(list);}});
const HEADS_SQL='SELECT commit_id,stream,generation,group_digest,event_count FROM prediction_change_commit WHERE commit_id IN (SELECT value FROM json_each(?))';
// A page is read from the exact group cursor. The COMPLETE groups of the page are consumed at once and only an incomplete tail is carried (re-read from the cursor of the last ack): the work held at a time is
// one page, or one legal group larger than a page (read across pages, applied and acknowledged as ONE batch, never split; `limits.maxGroupRows` refuses it instead of capping it silently).
async function readPrefix(db,cursor,pageLimit,acct){
 let rows=[],after=cursor;
 for(;;){
  const page=await readJournalPage(db,{afterSeq:after,limit:pageLimit});
  rows.push(...page.rows);
  const lastMarker=rows.map(r=>r.kind).lastIndexOf('commit');
  if(lastMarker>=0||!page.rows.length)return lastMarker>=0?rows.slice(0,lastMarker+1):[];
  after=page.nextSeq;if(!page.full)return [];
 }
}
// apply(groups, ctx) -> the statements (injected writer) that put the VALIDATED groups into the shadow rows idempotently by commit id; they travel in the same atomic batch as the ack.
// Returns {status, ack, report, coverage, control}. Statuses: `refused` (a group did not validate: the valid prefix before it IS applied and acknowledged), `resource_limited` (a measured limit refused
// a group or batch; nothing of it applied), `holdpoint` (maxPages reached), `journal_moved` (the journal grew after the last read), `coverage_problem`, `coverage_incomplete`, `no_ack_yet` (nothing to apply,
// no baseline row written) and `acknowledged_to_watermark` (acknowledged to the closing journal high-water with complete coverage bound to that read). It never claims cutover readiness and never retries.
export async function consumeJournal({db:rawDb,ledger,apply,operation,baselineReceipt=null,now=()=>new Date().toISOString(),coverageSteps=4}){
 verifyOperation(operation);
 const token=operation.token,{pageLimit,maxPages}=operation.limits;
 if(typeof apply!=='function'||!ledger||typeof ledger.read!=='function'||typeof ledger.commit!=='function')throw failed('interfaces_required','apply and ledger');
 const acct={reads:0,batches:0},db=metered(rawDb,acct);
 const report={pages:0,groups:0,events:0,rowsRead:0,bytesRead:0,peakRows:0,applyStatements:0,ackStatements:0,reads:0,batches:0,ledgerReads:0,resumedFrom:null,refusal:null,limited:null};
 let control=await readControl(db);
 const ready=snapshotReadiness(control),drift=tokenProblems(token,control);
 if(!ready.ready||drift.length)throw failed('not_ready',[...ready.reasons,...drift].join(','));
 const stored=await ledger.read();report.ledgerReads++;
 let cp=startPass(control),previous=stored??null,coverageCp;
 if(stored){
  if(stored.bindingDigest!==operation.digest)throw failed('binding_mismatch','the stored acknowledgement belongs to another snapshot or manifest');
  cp=await resumePass(db,cp,control,stored);
  if(stored.coverage)coverageCp=stored.coverage;
 }else if(!HEX64.test(baselineReceipt||''))throw failed('baseline_not_established','a first acknowledgement needs the digest of the completed initial snapshot receipt');
 report.resumedFrom=cp.appliedSeq;
 const receipt=stored?stored.baselineReceipt:baselineReceipt;
 let status=null,budgetHit=false;
 while(!status){
  if(report.pages>=maxPages){budgetHit=true;break;}
  const rows=await readPrefix(db,cp.afterSeq,pageLimit,acct);
  if(!rows.length)break;
  report.rowsRead+=rows.length;report.bytesRead+=rows.reduce((n,r)=>n+(r.evidenceJson?.length||0),0);report.peakRows=Math.max(report.peakRows,rows.length);
  control=await readControl(db);
  const drifted=tokenProblems(token,control);
  if(drifted.length)throw failed('not_ready',drifted.join(','));
  const parsed=groupsOfRows(rows);
  const coverage=await verifyCoverage(db,control,coverageCp,{limit:pageLimit});
  const heads=new Map();
  if(parsed.groups.length){
   const [headRows]=(await db.batch([db.prepare(HEADS_SQL).bind(JSON.stringify(parsed.groups.map(g=>g.commitId)))])).map(r=>r.results);
   for(const h of headRows)heads.set(h.commit_id,h);
  }
  const valid=[];let refusal=parsed.refusal;
  for(const g of parsed.groups){
   const problem=headProblem(g,heads.get(g.commitId),coverage.checkpoint.verified);
   if(problem){refusal={commitId:g.commitId,code:problem,detail:coverage.problems.map(p=>p.stream+':'+p.code).join(',')};break;}
   valid.push(g);
  }
  if(!valid.length){report.refusal=refusal;status=refusal?'refused':null;break;}
  const maxRows=Math.max(...valid.map(g=>g.rows));
  if(operation.limits.maxGroupRows!==undefined&&maxRows>operation.limits.maxGroupRows){report.limited={limit:'maxGroupRows',measured:maxRows};status='resource_limited';break;}
  const statements=await apply(valid,{passId:cp.passId,fromSeq:cp.appliedSeq});
  if(!Array.isArray(statements))throw failed('apply_contract','apply must return statements');
  const last=valid[valid.length-1],ack={passId:cp.passId,appliedSeq:last.lastSeq,lastCommitId:last.commitId};
  const ackSql=ackStatements({previous,next:ack,operation,baselineReceipt:receipt,coverage:coverage.checkpoint,at:now()});
  if(operation.limits.maxStatements!==undefined&&statements.length+ackSql.length>operation.limits.maxStatements){report.limited={limit:'maxStatements',measured:statements.length+ackSql.length};status='resource_limited';break;}
  await commitAck(ledger,[...statements,...ackSql],ack,previous,operation.digest,report);
  const acked=rows.filter(r=>r.seq<=last.lastSeq);
  cp=advance(cp,{afterSeq:cp.afterSeq,rows:acked,nextSeq:last.lastSeq,boundary:true,full:false},ack);
  previous={...ack,bindingDigest:operation.digest,baselineReceipt:receipt,coverage:coverage.checkpoint};coverageCp=coverage.checkpoint;
  report.pages++;report.groups+=valid.length;report.events+=valid.reduce((n,g)=>n+g.events.length,0);report.applyStatements+=statements.length;report.ackStatements+=ackSql.length;
  if(refusal){report.refusal=refusal;status='refused';}
 }
 // closing: a FRESH read, never the one a page started from; coverage resumes from the stored stamped checkpoint and its progress is persisted
 const closing=await readControl(db);
 let cov=await verifyCoverage(db,closing,coverageCp,{limit:pageLimit});
 for(let i=1;i<coverageSteps&&cov.ok&&!cov.complete;i++)cov=await verifyCoverage(db,closing,cov.checkpoint,{limit:pageLimit});
 if(previous&&cov.checkpoint&&!same(cov.checkpoint,coverageCp??null)){
  const ack={passId:previous.passId,appliedSeq:previous.appliedSeq,lastCommitId:previous.lastCommitId};
  const ackSql=ackStatements({previous:ack,next:ack,operation,baselineReceipt:receipt,coverage:cov.checkpoint,at:now()});
  await commitAck(ledger,ackSql,ack,previous,operation.digest,report,{coverageOnly:true});report.ackStatements+=ackSql.length;
  previous={...previous,coverage:cov.checkpoint};
 }
 const acked=previous?previous.appliedSeq:closing.activatedSeq;
 if(!status){
  if(budgetHit&&closing.journalHigh>acked)status='holdpoint';
  else if(closing.journalHigh>acked)status='journal_moved';
  else if(!previous)status='no_ack_yet';
  else if(!cov.ok)status='coverage_problem';
  else if(!cov.complete)status='coverage_incomplete';
  else status='acknowledged_to_watermark';
 }
 report.reads=acct.reads;report.batches=acct.batches;
 return {status,cutoverReady:false,acknowledgedToWatermark:status==='acknowledged_to_watermark',checkpoint:cp,ack:previous?{passId:previous.passId,appliedSeq:previous.appliedSeq,lastCommitId:previous.lastCommitId}:null,report,coverage:cov,control:closing,binding:operation.digest};
}
// An ack batch whose receipt is unknown is NEVER retried: the stored row is read back. Equal to the new ack: it landed; equal to the previous one: it did not (the error is raised, no retry);
// anything else, or an unreadable store, is `ack_unknown` and stops the pass.
async function commitAck(ledger,statements,ack,previous,bindingDigest,report,{coverageOnly=false}={}){
 try{await ledger.commit(statements,ack,previous);return;}
 catch(error){
  let row;
  try{row=await ledger.read();report.ledgerReads++;}catch{throw failed('ack_unknown','the commit failed and the stored acknowledgement is unreadable: '+String(error?.message||error).slice(0,120));}
  const is=r=>r&&r.passId===ack.passId&&r.appliedSeq===ack.appliedSeq&&r.lastCommitId===ack.lastCommitId&&r.bindingDigest===bindingDigest;
  if(is(row)&&(!coverageOnly||row.coverage!==undefined))return; // the batch landed before the error: the acknowledgement is durable
  if((!previous&&!row)||(previous&&row&&row.appliedSeq===previous.appliedSeq&&row.lastCommitId===previous.lastCommitId))throw error;
  throw failed('ack_unknown','stored acknowledgement is neither the previous nor the new one');
 }
}
