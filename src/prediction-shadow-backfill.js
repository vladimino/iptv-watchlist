// AIR-888 (ADR 0245 node P8, offline preparation). DORMANT: nothing in the Worker, the runner, a route, a script or an MCP tool imports this module. It performs no production read or write
// by itself; every database handle and every writer is injected by a caller that holds an owner GO. It is the operator protocol that P8 (shadow backfill and incremental reconciliation) will run.
// Contract: docs/reference/data/prediction-shadow-backfill.md. Closure and journal contract it consumes: docs/reference/data/prediction-migration-control-contract.md (P18).
//
// What it holds
//   1. Readiness checks and the PINNED snapshot token (ENABLE strictly before the first snapshot, then identity of the pass: activated_seq, baselines, counters, journal high-water).
//   2. The two owner GO envelopes as data: ENABLE (L2) and the bounded shadow write (L3). Neither is requested, signed or run here.
//   3. Journal consumption: complete commit groups only, chunk pieces verified `0..n-1` and reassembled, evidence digests verified, an ack persisted ATOMICALLY with the apply statements
//      (compare-and-swap on the previous ack), advance only after the ack. The scan-based `catchUp` of change capture is NOT used.
//
// What it does not hold (stated, not hidden): the legacy-holder loader, the shadow writer that turns a holder or a group into relational rows, and the persistent ack ledger table. They are
// separate deliveries; the reasons and the minimum contract of each are in the reference. `apply` and `ledger` are therefore interfaces here.
import {digestOf,passIdOf,startPass,advance,resumePass,readControl,readJournalPage,verifyCoverage,MAX_PAGE} from './prediction-migration-control.js';

export const SHADOW_BACKFILL_VERSION=1;
export class ShadowBackfillError extends Error{constructor(code,detail){super(code+(detail?': '+detail:''));this.name='ShadowBackfillError';this.code=code;}}
const failed=(code,detail)=>new ShadowBackfillError(code,detail);

// ---- 1. readiness and the pinned snapshot token -------------------------------------------------------------------------------------------------------------------------------------------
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
// A snapshot may start only on an enabled, open, unfenced journal. The token pins what the pass is about; a re-ENABLE changes `passId`, so an old token can never certify a new journal.
export function snapshotReadiness(control,pinnedPassId=null){
 const reasons=[];
 if(!control||control.version===undefined)return {ready:false,reasons:['control_unread']};
 if(!control.journalActive)reasons.push('journal_not_enabled');
 if(control.state!=='open')reasons.push('old_writers_not_open');
 if(control.newCommits!==0)reasons.push('new_authority_already_committed');
 if(control.modes.main!=='d1'||control.modes.aux!=='d1')reasons.push('authority_marker_not_d1');
 for(const s of ['main','aux','recovery'])if(control.counters[s]<control.baselines[s])reasons.push('counter_behind_baseline:'+s);
 if(pinnedPassId!==null&&control.journalActive&&passIdOf(control)!==pinnedPassId)reasons.push('pass_identity_changed');
 return {ready:reasons.length===0,reasons};
}
export function snapshotToken(control){
 const r=snapshotReadiness(control);
 if(!r.ready)throw failed('snapshot_not_ready',r.reasons.join(','));
 const body={version:SHADOW_BACKFILL_VERSION,passId:passIdOf(control),activatedSeq:control.activatedSeq,baselines:control.baselines,counters:control.counters,journalHigh:control.journalHigh,fenceEpoch:control.fenceEpoch,modes:control.modes};
 return {...body,digest:digestOf(body)};
}
export const sameToken=(a,b)=>!!a&&!!b&&a.digest===b.digest&&digestOf({...a,digest:undefined})===digestOf({...b,digest:undefined});
// The delta the incremental reconciliation owes after a snapshot: everything committed in the three streams after the token's counters (each commit is one journal group).
export const deltaSince=(token,control)=>({main:control.counters.main-token.counters.main,aux:control.counters.aux-token.counters.aux,recovery:control.counters.recovery-token.counters.recovery,journalSeq:control.journalHigh-token.journalHigh});

// ---- 2. the owner GO envelopes (data only) ------------------------------------------------------------------------------------------------------------------------------------------------
// Two separate operations, never one implicit one. An envelope is a request for the owner to approve exactly this; this module cannot approve, sign or run it.
const FORBIDDEN=Object.freeze(['model_call','tmdb_call','epg_or_discovery_sync','flag_change','scheduled_task_change','access_change','lease_reset','automatic_retry','old_authority_write','marker_flip','fence','journal_disable','r2_write']);
export function enableEnvelope({control,limits={}}){
 const r=enableReadiness(control);
 return {kind:'prediction_p8_enable',level:'L2',version:SHADOW_BACKFILL_VERSION,preconditions:{ready:r.ready,reasons:r.reasons,observed:{state:control.state,modes:control.modes,counters:control.counters,journalHigh:control.journalHigh,fenceEpoch:control.fenceEpoch}},
  action:'set journal_active=1 with activated_seq and the three baselines, in one operation, with a read-back of the control row',
  drain:'the old writers are instrumented and journal from the first batch after the flip; a batch prepared before ENABLE fails its observed-bit CAS and retries (the S2 contract); no writer drain is required, no fence is taken',
  holdpoints:['owner GO naming this operation and the observed control row','read-back of journal_active, activated_seq and baselines equal to the plan','no P8 snapshot before the read-back'],
  stop:['any precondition reason','read-back differs from the plan'],limits,forbidden:[...FORBIDDEN,'snapshot','backfill']};
}
export function shadowWriteEnvelope({token,manifestDigest,counts,limits={}}){
 if(!token||typeof token.digest!=='string')throw failed('token_required');
 if(typeof manifestDigest!=='string'||!/^[0-9a-f]{64}$/.test(manifestDigest))throw failed('manifest_digest_required','the exact dry-run manifest digest');
 return {kind:'prediction_p8_shadow_write',level:'L3',version:SHADOW_BACKFILL_VERSION,token,manifestDigest,dryRunCounts:counts??null,
  action:'insert shadow rows (versions, generations, pointers, lineage, reconciliation, retry, recovery-intent mapping) beside the legacy authority, one Film at a time, then consume the journal since the token with persisted acknowledgements',
  holdpoints:['owner GO naming the token digest and the manifest digest','dry-run counts reviewed: inventoried equals recorded, unaccounted zero, fenced and unavailable reported','per-Film guarded batch only; a refusal stops that Film, never the pass silently','stop after the first unexpected refusal class; resume from the ledger, never from a timestamp'],
  stop:['pass_identity_changed','stale_coverage','a refused guard other than an expected pointer move','ledger_behind_checkpoint','owner stop'],limits,forbidden:[...FORBIDDEN]};
}

// ---- 3. journal groups: complete, digest-verified, pieces reassembled ------------------------------------------------------------------------------------------------------------------------
const rowBearing=ev=>ev&&typeof ev==='object'&&ev.row&&typeof ev.row==='object';
function verifyDigest(row){
 let evidence;
 try{evidence=JSON.parse(row.evidenceJson);}catch{throw failed('evidence_unreadable','seq '+row.seq);}
 if(row.kind==='commit')return {evidence};
 const content=rowBearing(evidence)?digestOf(evidence.row):typeof evidence.contentSha256==='string'&&evidence.ref?evidence.contentSha256:digestOf(null);
 if(content!==row.evidenceDigest)throw failed('evidence_digest_mismatch','seq '+row.seq+' '+row.family);
 return {evidence};
}
// Reassembles the long fields the S2 producer split across sibling events (`<field>`, `<field>_piece`, `<field>_pieces`). The piece indices of one logical event must be exactly 0..n-1 in journal order,
// every piece must agree on n and on the other columns; anything else is an incomplete group, never applied.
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
  if(!open.has(key)){const slot={pieces:[],count,ev,name,at:out.length};open.set(key,slot);out.push(slot);}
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
// rows: contiguous journal rows from a group boundary. Returns the COMPLETE groups and the unfinished tail (never applied). A group must close with its own commit marker.
export function groupsOfRows(rows){
 const groups=[];let current=null;
 for(const row of rows){
  const {evidence}=verifyDigest(row);
  if(!current)current={commitId:row.commitId,events:[],firstSeq:row.seq};
  if(row.commitId!==current.commitId)throw failed('incomplete_group','rows of '+current.commitId+' interleaved with '+row.commitId);
  if(row.kind==='commit'){
   if(evidence?.commitId!==row.commitId)throw failed('commit_marker_mismatch',row.commitId);
   groups.push({commitId:current.commitId,firstSeq:current.firstSeq,lastSeq:row.seq,events:reassemble(current.events,current.commitId)});current=null;continue;
  }
  current.events.push({seq:row.seq,family:row.family,kind:row.kind,eventKey:row.eventKey,evidence,evidenceDigest:row.evidenceDigest});
 }
 return {groups,tail:current?{commitId:current.commitId,rows:current.events.length}:null};
}

// ---- 4. the ack ledger interface and the proposed minimum shape ------------------------------------------------------------------------------------------------------------------------------
// `ledger.read()` -> the last durably persisted {passId,appliedSeq,lastCommitId} or null. `ledger.commit(statements,ack,previous)` persists the apply statements AND the ack in ONE atomic batch, and fails
// (changing nothing) when the stored ack is no longer `previous` (a second pass, a replayed commit). The statement shape below is the PROPOSED minimum, proven on the real schema in the test with
// a table the TEST creates; no migration number is reserved and nothing is applied by this PR (reference, section 'The ack ledger').
export const PROPOSED_ACK_DDL='CREATE TABLE prediction_shadow_ack (pass_id TEXT PRIMARY KEY, applied_seq INTEGER NOT NULL CHECK (applied_seq >= 0), last_commit_id TEXT, token_digest TEXT NOT NULL, updated_at TEXT NOT NULL) STRICT;';
export function ackStatements({previous,next,tokenDigest,at}){
 const cas=['UPDATE prediction_domain_cas SET ok=(SELECT COUNT(*) FROM prediction_shadow_ack WHERE pass_id=? AND applied_seq=?) WHERE id=1',[next.passId,previous?previous.appliedSeq:-1]];
 const guard=['UPDATE prediction_domain_cas SET ok=(SELECT COUNT(*) FROM prediction_migration_control WHERE id=1 AND state=\'open\' AND journal_active=1) WHERE id=1',[]];
 const write=previous
  ?['UPDATE prediction_shadow_ack SET applied_seq=?,last_commit_id=?,updated_at=? WHERE pass_id=? AND applied_seq=?',[next.appliedSeq,next.lastCommitId,at,next.passId,previous.appliedSeq]]
  :['INSERT INTO prediction_shadow_ack(pass_id,applied_seq,last_commit_id,token_digest,updated_at) VALUES (?,?,?,?,?)',[next.passId,next.appliedSeq,next.lastCommitId,tokenDigest,at]];
 // a first ack has no row to compare: the CAS counts 0 rows for applied_seq -1, so it is replaced by an absence check
 return previous?[guard,cas,write]:[guard,['UPDATE prediction_domain_cas SET ok=(SELECT 1-COUNT(*) FROM prediction_shadow_ack WHERE pass_id=?) WHERE id=1',[next.passId]],write];
}

// ---- 5. one bounded consumption pass --------------------------------------------------------------------------------------------------------------------------------------------------------
// apply(groups, ctx) -> the statements (injected writer) that put the groups into the shadow rows idempotently; they travel in the same atomic batch as the ack.
// Stops when the journal has no complete group beyond the ack (caught up to the read high-water), or after `maxPages` boundary pages (a holdpoint), or on the first error (resume from the ledger).
export async function consumeJournal({db,ledger,apply,token=null,pageLimit=200,maxPages=Infinity,now=()=>new Date().toISOString(),meter=null}){
 if(!Number.isInteger(pageLimit)||pageLimit<2||pageLimit>MAX_PAGE)throw failed('page_limit','2..'+MAX_PAGE);
 if(typeof apply!=='function'||!ledger||typeof ledger.read!=='function'||typeof ledger.commit!=='function')throw failed('interfaces_required','apply and ledger');
 const control=await readControl(db,{meter});
 const ready=snapshotReadiness(control,token?token.passId:null);
 if(!ready.ready)throw failed('not_ready',ready.reasons.join(','));
 const stored=await ledger.read();
 let cp=startPass(control);
 if(stored)cp=await resumePass(db,cp,control,stored);
 let previous=stored??null;
 const report={pages:0,groups:0,events:0,statements:0,rowsRead:0,resumedFrom:cp.appliedSeq,stopped:null,caughtUp:false,tail:null};
 while(report.pages<maxPages){
  const rows=[];let after=cp.afterSeq,page;
  for(;;){
   page=await readJournalPage(db,{afterSeq:after,limit:pageLimit,meter});
   rows.push(...page.rows);report.rowsRead+=page.rows.length;
   if(page.boundary)break;
   after=page.nextSeq;
  }
  if(!rows.length){report.caughtUp=true;break;}
  const {groups,tail}=groupsOfRows(rows);
  if(tail)throw failed('incomplete_group','boundary page ended inside '+tail.commitId);
  const statements=await apply(groups,{passId:cp.passId,fromSeq:cp.appliedSeq});
  if(!Array.isArray(statements))throw failed('apply_contract','apply must return statements');
  const last=rows[rows.length-1],ack={passId:cp.passId,appliedSeq:last.seq,lastCommitId:last.commitId};
  const synthetic={afterSeq:cp.afterSeq,rows,nextSeq:last.seq,boundary:true,full:false};
  await ledger.commit([...statements,...ackStatements({previous,next:ack,tokenDigest:token?token.digest:'unpinned',at:now()})],ack,previous);
  cp=advance(cp,synthetic,ack);previous=ack;
  report.pages++;report.groups+=groups.length;report.events+=groups.reduce((n,g)=>n+g.events.length,0);report.statements+=statements.length;
 }
 if(!report.caughtUp)report.stopped='page_budget';
 const closing=await readControl(db,{meter});
 const coverage=await verifyCoverage(db,closing,undefined,{meter});
 return {checkpoint:cp,ack:previous,report,coverage,control:closing};
}
