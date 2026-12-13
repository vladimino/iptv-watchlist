// AIR-834 (ADR 0245 decision 16, node P18), second rework after the independent re-review of PR 1289. Since AIR-864 (S2)
// the statement builders below are the PRODUCER contract of the live legacy writers (prediction-d1, prediction-aux-d1,
// prediction-recovery-intent import them; the Worker bundle scopes this module as PredictionMigrationControl). The
// CONSUMER half below them (readControl, verifyCoverage, completion, …) still has no production caller: P8/P11 will call it.
// CONSUMER side of two explicit contracts whose PRODUCER side (schema S1, writer integration S2) is separate inert delivery work:
//   1. a temporary committed change journal: typed per-family events with immutable evidence, one commit group per write, commit-level idempotency BEFORE the source mutation;
//   2. a reversible-until-first-new-commit legacy closure marker (`open` / `fenced`), checked in the SAME batch by every instrumented old writer.
// The schema is migrations/0068_prediction_migration_control.sql (applied inertly by S1_APPLY, AIR-863; the producer integration is AIR-864 S2). Reference: docs/reference/data/prediction-migration-control-contract.md.
import {sha256Hex} from './sha256-sync.js';

export const MIGRATION_CONTROL_VERSION=3;
export const FENCED_MODE='fenced';
export const STREAMS=Object.freeze(['main','aux','recovery']);
export const MAX_PAGE=500;
export const MAX_ADDRESSED_FILMS=200;
const MAX_STAGE=10;

// Per-family typed event identity: the fields a producer MUST persist atomically at commit (never reconstructed later). `eventKey` = digest of these fields, so two identical-content
// generations differ by generation provenance (`generatedAt`, `producedBy`) and the exact version binding, and a lineage rotation names the version that left and the one that took its place.
// `identity` fields name the occurrence; `content` says the committed content itself is preserved: either the full committed `row` (the actual columns, e.g. features_json, r2_key,
// content_sha256, generated_at, invalidated_at for a fingerprint) or an immutable retained reference `ref` plus the actual `contentSha256` of the committed content. A hash of a small
// descriptor is never accepted as the content. The evidence digest is the digest of the row, or the writer's content digest for a reference.
export const EVENT_TYPES=Object.freeze({
 fingerprint:{identity:['filmId','generatedAt','producedBy','binding'],content:true},
 pointer:{identity:['filmId','binding'],content:true},
 lineage:{identity:['filmId','replacedAt','binding','rotatedOut'],content:true},
 retry_or_hold:{identity:['filmId','state','reason','until'],content:false},
 recovery_intent:{identity:['cohortId','filmId','state','tokens'],content:false},
 stage:{identity:['filmId','itemDigest','heldByRunId','drained'],content:false},
 manifest:{identity:['runId'],content:true},
 run_record:{identity:['runId','state'],content:true},
 source_revision:{identity:['runId','revision'],content:true},
 outbox_event:{identity:['eventKey','state'],content:true},
 profile:{identity:['version'],content:true},
 deletion:{identity:['family','key','reason'],content:false},
});

// The producer schema is migration 0068 (S1, AIR-862); the offline proof runs against that real migration, not a fixture.

const canon=value=>{
 if(Array.isArray(value))return '['+value.map(canon).join(',')+']';
 if(value&&typeof value==='object')return '{'+Object.keys(value).sort().map(key=>JSON.stringify(key)+':'+canon(value[key])).join(',')+'}';
 return JSON.stringify(value===undefined?null:value);
};
export const digestOf=value=>sha256Hex(canon(value));
export class MigrationControlError extends Error{constructor(code,detail){super(code+(detail?': '+detail:''));this.name='MigrationControlError';this.code=code;}}
const failed=(code,detail)=>new MigrationControlError(code,detail);
const num=v=>v==null?null:Number(v);

// ---- Producer contract, as statement builders (S2 calls exactly these; the tests drive them as the reference) -----------------------------------------------------------------------
// 1. guard: the control row must exist, be `open`, and match the activation bit the writer observed when it built
// this batch (review P1.4 residual): a batch prepared inactive that would commit after ENABLE fails the CAS here
// and the caller's existing retry re-reads authority and journals properly. A missing row makes the subquery 0, so
// the CAS (ok CHECK =1) refuses the whole batch: an absent marker fails closed. Called without the bit (the
// consumer-side reference writers), it checks only `state='open'`.
export const writerGuardStatement=(journalActive)=>['UPDATE prediction_domain_cas SET ok=(SELECT COUNT(*) FROM prediction_migration_control WHERE id=1 AND state=\'open\''+(journalActive===true?' AND journal_active=1':journalActive===false?' AND journal_active=0':'')+') WHERE id=1',[]];
const ACTIVE='EXISTS (SELECT 1 FROM prediction_migration_control WHERE id=1 AND journal_active=1)';
// Typed events: every field of the family is required (a missing id is refused), the evidence is stored as an immutable JSON payload with its digest.
export function eventsOf(events){
 return events.map(ev=>{
  const type=EVENT_TYPES[ev.family];
  if(!type)throw failed('event_family',String(ev.family));
  if(!['added','changed','removed'].includes(ev.kind))throw failed('event_kind',String(ev.kind));
  const evd=ev.evidence||{};
  for(const f of type.identity)if(evd[f]===undefined)throw failed('event_field_missing',ev.family+'.'+f);
  const evidence=Object.fromEntries(type.identity.map(f=>[f,evd[f]]));
  let contentDigest=digestOf(null);
  if(type.content&&ev.kind!=='removed'){
   const hasRow=evd.row&&typeof evd.row==='object',hasRef=typeof evd.ref==='string'&&evd.ref&&typeof evd.contentSha256==='string'&&evd.contentSha256;
   if(!!hasRow===!!hasRef)throw failed('event_content','exactly one of the committed row or (ref and contentSha256) is required for '+ev.family);
   if(hasRow){evidence.row=evd.row;contentDigest=digestOf(evd.row);}else{evidence.ref=evd.ref;evidence.contentSha256=evd.contentSha256;contentDigest=evd.contentSha256;}
  }
  return {family:ev.family,kind:ev.kind,eventKey:digestOf({family:ev.family,kind:ev.kind,evidence}),evidenceJson:canon(evidence),evidenceDigest:contentDigest};
 });
}
export const groupDigest=events=>digestOf(eventsOf(events).map(e=>[e.family,e.kind,e.eventKey]).sort());
// 2. commit-level idempotency BEFORE the source mutation: the commit row (PK commit_id, UNIQUE stream+generation) is inserted first, so a replayed or colliding commit aborts the whole batch
//    before the source write runs. `classifyReplay` then decides replay (equal group digest) versus conflict (a changed payload or a different generation).
export function commitHeadStatement({commitId,stream,generation,writer,committedAt,events}){
 if(!STREAMS.includes(stream))throw failed('journal_stream',String(stream));
 const list=eventsOf(events);
 return ['INSERT INTO prediction_change_commit(commit_id,stream,generation,group_digest,event_count,writer,committed_at) SELECT ?,?,?,?,?,?,? WHERE '+ACTIVE,[commitId,stream,generation,groupDigest(events),list.length,writer,committedAt]];
}
// 3. the events of the group and its closing commit marker, AFTER the source mutation, same batch.
export function eventStatements({commitId,events}){
 const rows=eventsOf(events).map(e=>[e.family,e.eventKey,e.kind,e.evidenceDigest,e.evidenceJson]);
 rows.push(['commit',commitId+'#commit','commit',digestOf({commitId}),canon({commitId})]);
 return rows.map(r=>['INSERT INTO prediction_change_journal(commit_id,family,event_key,kind,evidence_digest,evidence_json) SELECT ?,?,?,?,?,? WHERE '+ACTIVE,[commitId,...r]]);
}
// 4. closure transitions. `fence` and `reopen` change only `state` and `fence_epoch` (invalidating every earlier completion token); the trigger refuses any reopen after the first
//    new-authority commit. Each is followed by a CAS that fails the batch when the transition did not happen.
const cas=(sql,params=[])=>['UPDATE prediction_domain_cas SET ok=(SELECT '+sql+') WHERE id=1',params];
// Every transition names the epoch it expects and checks, in the same batch, that THAT transition happened (state and the exact resulting epoch), so a delayed or repeated statement
// from an earlier fence cannot act on a later one (the expected-generation pattern of the Film/Person authority, not a new token system).
const CTL_AT="prediction_migration_control WHERE id=1 AND ";
// S1: the SAME batch that fences the control row moves the domain and aux markers to the widened mode `fenced` (generation UNCHANGED: it is the journaled stream counter) so uninstrumented old code, which treats every non-`d1` mode as unavailable, fails closed;
// `reopen` restores the recorded prior modes atomically. The marker triggers of migration 0068 refuse any other way into or out of `fenced`.
export const fenceStatements=(expectedEpoch)=>{
 if(!Number.isInteger(expectedEpoch))throw failed('expected_epoch');
 const fenced=CTL_AT+"state='fenced' AND fence_epoch=? AND new_commits=0";
 return [['UPDATE prediction_migration_control SET state=\'fenced\', fence_epoch=fence_epoch+1, fenced_domain_mode=(SELECT mode FROM prediction_domain_authority WHERE id=1), fenced_aux_mode=(SELECT mode FROM prediction_aux_authority WHERE id=1) WHERE id=1 AND state=\'open\' AND fence_epoch=? AND new_commits=0',[expectedEpoch]],
  ['UPDATE prediction_domain_authority SET mode=\'fenced\' WHERE id=1 AND mode<>\'fenced\' AND EXISTS (SELECT 1 FROM '+fenced+')',[expectedEpoch+1]],
  ['UPDATE prediction_aux_authority SET mode=\'fenced\' WHERE id=1 AND mode<>\'fenced\' AND EXISTS (SELECT 1 FROM '+fenced+')',[expectedEpoch+1]],
  cas('(SELECT COUNT(*) FROM '+fenced+' AND fenced_domain_mode IN (\'r2\',\'d1\') AND fenced_aux_mode IN (\'r2\',\'closed\',\'d1\')) * (SELECT COUNT(*) FROM prediction_domain_authority WHERE id=1 AND mode=\'fenced\') * (SELECT COUNT(*) FROM prediction_aux_authority WHERE id=1 AND mode=\'fenced\')',[expectedEpoch+1])];
};
export const reopenStatements=(expectedEpoch)=>{
 if(!Number.isInteger(expectedEpoch))throw failed('expected_epoch');
 const open=CTL_AT+"state='open' AND fence_epoch=? AND new_commits=0";
 return [['UPDATE prediction_migration_control SET state=\'open\', fence_epoch=fence_epoch+1 WHERE id=1 AND state=\'fenced\' AND fence_epoch=? AND new_commits=0',[expectedEpoch]],
  ['UPDATE prediction_domain_authority SET mode=(SELECT fenced_domain_mode FROM prediction_migration_control WHERE id=1) WHERE id=1 AND mode=\'fenced\' AND EXISTS (SELECT 1 FROM '+open+')',[expectedEpoch+1]],
  ['UPDATE prediction_aux_authority SET mode=(SELECT fenced_aux_mode FROM prediction_migration_control WHERE id=1) WHERE id=1 AND mode=\'fenced\' AND EXISTS (SELECT 1 FROM '+open+')',[expectedEpoch+1]],
  cas('(SELECT COUNT(*) FROM '+open+' ) * (SELECT COUNT(*) FROM prediction_domain_authority d WHERE d.id=1 AND d.mode=(SELECT fenced_domain_mode FROM prediction_migration_control WHERE id=1)) * (SELECT COUNT(*) FROM prediction_aux_authority a WHERE a.id=1 AND a.mode=(SELECT fenced_aux_mode FROM prediction_migration_control WHERE id=1))',[expectedEpoch+1])];
};
export const newAuthorityCommitStatements=(expectedEpoch)=>{
 if(!Number.isInteger(expectedEpoch))throw failed('expected_epoch');
 return [['UPDATE prediction_migration_control SET new_commits=new_commits+1 WHERE id=1 AND state=\'fenced\' AND fence_epoch=?',[expectedEpoch]],
  cas('COUNT(*) FROM prediction_migration_control WHERE id=1 AND state=\'fenced\' AND fence_epoch=? AND new_commits>0',[expectedEpoch])];
};

// ---- Consumer ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
async function run(db,statements,meter){
 if(meter)meter.count('statements',statements.length).count('batches');
 let res;
 try{res=await db.batch(statements.map(([sql,params])=>db.prepare(sql).bind(...(params||[]))));}
 catch(error){throw failed('migration_control_unavailable',String(error?.message||error).slice(0,160));}
 return res.map(item=>{const rows=item?.results;if(!Array.isArray(rows))throw failed('migration_control_unavailable','rows');if(meter)meter.count('rows_read',rows.length);return rows;});
}
// Exact facts, not proxies. Active intents and held stage rows by payload; the addressed Films by their film row, redirect, canonical revision and external-id claims (the rows of
// the identity snapshot of the Film resolver that decide ownership), bounded by the addressed set. All of it is read in one batch.
const STAGE_SQL='SELECT COALESCE(json_group_array(json_array(film_id,position,item_digest,held_by_run_id)),\'[]\') AS v,COUNT(*) AS n FROM (SELECT * FROM prediction_batch_stage ORDER BY position LIMIT '+(MAX_STAGE+1)+')';
const IDENT=(inner)=>'SELECT COALESCE(json_group_array(json_array('+inner.cols+')),\'[]\') AS v FROM (SELECT '+inner.cols+' FROM '+inner.from+' ORDER BY '+inner.order+')';
// The existing canonical identity read-set (the Film resolver's snapshot): the Film/Person authority marker, the Films' own rows, redirects, canonical revisions and claims, the COMPETING
// claims on the same typed (scheme, value) held by ANY Film, and the retirement/restore ledger of the movie ids the addressed Films claim; absence is part of each value.
const IDENTITY_PARTS=Object.freeze({
 marker:{sql:'SELECT json_object(\'rows\',COUNT(*),\'mode\',MAX(mode),\'cutover\',MAX(cutover),\'generation\',MAX(generation)) AS v FROM film_person_authority WHERE id=1',params:()=>[]},
 films:{cols:'id',from:'film WHERE id IN (SELECT value FROM json_each(?))',order:'id'},
 redirects:{cols:'from_id,to_film_id',from:'film_redirect WHERE from_id IN (SELECT value FROM json_each(?)) OR to_film_id IN (SELECT value FROM json_each(?))',order:'from_id',twice:true},
 revisions:{cols:'id,revision',from:'canonical_revision WHERE kind=\'film\' AND id IN (SELECT value FROM json_each(?))',order:'id'},
 claims:{cols:'film_id,scheme,value,trusted,conflicting',from:'film_external_id WHERE film_id IN (SELECT value FROM json_each(?))',order:'film_id,scheme,value'},
 competing:{cols:'film_id,scheme,value,trusted,conflicting',from:'film_external_id WHERE (scheme,value) IN (SELECT scheme,value FROM film_external_id WHERE film_id IN (SELECT value FROM json_each(?)))',order:'scheme,value,film_id'},
 retirements:{cols:'seq,film_id,kind,movie_id,tv_id,supersedes_seq',from:'tmdb_retirement_decision WHERE movie_id IN (SELECT value FROM film_external_id WHERE scheme=\'tmdb\' AND film_id IN (SELECT value FROM json_each(?)))',order:'seq'},
});
const IDENTITY_NAMES=Object.keys(IDENTITY_PARTS);
const partSql=p=>p.sql||IDENT(p);
const partParams=(p,j)=>p.params?p.params():p.twice?[j,j]:[j];
const identityStatements=ids=>{const j=JSON.stringify(ids);return IDENTITY_NAMES.map(n=>[partSql(IDENTITY_PARTS[n]),partParams(IDENTITY_PARTS[n],j)]);};
// Active recovery intents and cohorts are NOT capped by this module: the retained state is whatever the lifecycle holds (RECOVERY_LIMITS allows 300 active intents, and 275 live ones are on
// record), including expired-but-still-active rows. They are read and fenced in keyset PAGES of PAGE_ROWS rows; each page is one bounded statement and an absence statement closes the tail.
const PAGE_ROWS=100;
const PAGED={
 intents:{from:'prediction_recovery_intent WHERE state=\'active\'',cols:'cohort_id,film_id,canonical_film_id,mode,prediction_token,fingerprint_token,expires_at',key:['cohort_id','film_id']},
 cohorts:{from:'prediction_recovery_cohort WHERE state=\'active\'',cols:'cohort_id,mode,film_count,request_digest,expires_at',key:['cohort_id']},
};
const pageSql=(def,after)=>'SELECT COALESCE(json_group_array(json_array('+def.cols+')),\'[]\') AS v,COUNT(*) AS n,MAX('+def.key.join('||char(31)||')+') AS last FROM (SELECT '+def.cols+' FROM '+def.from+(after?' AND ('+def.key.join(',')+') > ('+def.key.map(()=>'?').join(',')+')':'')+' ORDER BY '+def.key.join(',')+' LIMIT '+PAGE_ROWS+')';
export async function readPaged(db,name,{meter}={}){
 const def=PAGED[name],pages=[];let after=null;
 for(;;){
  const [rows]=await run(db,[[pageSql(def,after),after||[]],...(after?[]:[])],meter);
  const r=rows[0];if(!r)throw failed('migration_control_unavailable','page');
  // the last key as its columns: read it with one more bounded statement, never by parsing the JSON
  const n=num(r.n);
  const lastRow=n?JSON.parse(r.v).at(-1):null;
  const key=n?def.key.map(k=>lastRow[def.cols.split(',').indexOf(k)]):null;
  pages.push({after,json:r.v,n,key});
  if(n<PAGE_ROWS)break;after=key;
 }
 return pages;
}
export async function readIdentity(db,ids,{meter}={}){
 if(!Array.isArray(ids)||ids.length>MAX_ADDRESSED_FILMS)throw failed('addressed_films','at most '+MAX_ADDRESSED_FILMS+' per chunk');
 const sorted=[...new Set(ids)].sort();
 const res=await run(db,identityStatements(sorted),meter);
 return {films:sorted,facts:Object.fromEntries(IDENTITY_NAMES.map((n,i)=>[n,res[i][0].v]))};
}

export async function readControl(db,{films=[],meter}={}){
 if(!Array.isArray(films)||films.length>MAX_ADDRESSED_FILMS)throw failed('addressed_films','at most '+MAX_ADDRESSED_FILMS);
 const ids=[...new Set(films)].sort();
 const res=await run(db,[
  ['SELECT state,journal_active,activated_seq,main_gen0,aux_gen0,recovery_rev0,fence_epoch,new_commits FROM prediction_migration_control WHERE id=1'],
  ['SELECT mode,generation FROM prediction_domain_authority WHERE id=1'],
  ['SELECT mode,generation FROM prediction_aux_authority WHERE id=1'],
  ['SELECT revision FROM prediction_recovery_revision WHERE id=1'],
  ['SELECT COALESCE(MAX(seq),0) AS hi FROM prediction_change_journal'],
  [STAGE_SQL],...identityStatements(ids),
 ],meter);
 const [control,main,aux,rec,journal,stage]=res,ident=res.slice(6);
 const intents=await readPaged(db,'intents',{meter}),cohorts=await readPaged(db,'cohorts',{meter});
 if(!control[0])throw failed('control_marker_missing','fail closed: the journal contract is not installed');
 if(!main[0]||!aux[0]||!rec[0])throw failed('counter_missing','fail closed: a stream counter row is missing');
 if(stage[0].n>MAX_STAGE)throw failed('evidence_overflow','held stage exceeds the 10-row table bound');
 const c=control[0];
 return {version:MIGRATION_CONTROL_VERSION,state:c.state,journalActive:c.journal_active===1,activatedSeq:num(c.activated_seq),fenceEpoch:num(c.fence_epoch),newCommits:num(c.new_commits),
  baselines:{main:num(c.main_gen0),aux:num(c.aux_gen0),recovery:num(c.recovery_rev0)},
  counters:{main:num(main[0].generation),aux:num(aux[0].generation),recovery:num(rec[0].revision)},modes:{main:main[0].mode,aux:aux[0].mode},
  journalHigh:num(journal[0].hi),intents,stage:stage[0].v,cohorts,
  identity:{films:ids,facts:Object.fromEntries(IDENTITY_NAMES.map((n,i)=>[n,ident[i][0].v]))},identityChunks:[]};
}

// Commit-level replay decision (after a refused/aborted commit head): equal group digest = an equivalent replay, nothing to redo; anything else is a conflict and is refused.
export async function classifyReplay(db,{commitId,stream,generation,events,meter}){
 const [rows]=await run(db,[['SELECT commit_id,stream,generation,group_digest FROM prediction_change_commit WHERE commit_id=? OR (stream=? AND generation=?)',[commitId,stream,generation]]],meter);
 if(!rows.length)return {kind:'none'};
 const same=rows.length===1&&rows[0].commit_id===commitId&&rows[0].stream===stream&&num(rows[0].generation)===generation&&rows[0].group_digest===groupDigest(events);
 return same?{kind:'replay_equivalent'}:{kind:'conflict',rows:rows.map(r=>r.commit_id)};
}

// Coverage is INCREMENTAL and exact: per stream the commit generations since the last verified one must be exactly verified+1, +2, ... with no gap or duplicate (UNIQUE enforces uniqueness),
// each group complete (event_count equals its events plus the commit marker), up to the stream counter. A bounded indexed range per call. The checkpoint it returns is MODULE-STAMPED
// (`stamp`): a caller cannot jump it by passing a bare number, and the result is BOUND to the counters, journal high-water, fence epoch and pass identity it was computed under.
const stampOf=(passId,verified)=>digestOf({passId,verified});
export async function verifyCoverage(db,control,checkpoint,{limit=200,meter}={}){
 if(!Number.isInteger(limit)||limit<1||limit>MAX_PAGE)throw failed('coverage_limit','1..'+MAX_PAGE);
 const passId=passIdOf(control);
 let verified;
 if(checkpoint===undefined||checkpoint===null)verified={...control.baselines};
 else{if(checkpoint.passId!==passId||checkpoint.stamp!==stampOf(passId,checkpoint.verified))throw failed('coverage_checkpoint','not issued by this module for this pass');verified={...checkpoint.verified};}
 const problems=[];
 for(const stream of STREAMS){
  let at=verified[stream];
  const target=control.counters[stream];
  if(at>target){problems.push({stream,code:'verified_ahead_of_counter'});continue;}
  if(at===target)continue;
  const [rows]=await run(db,[['SELECT c.generation AS g,c.event_count AS n,(SELECT COUNT(*) FROM prediction_change_journal j WHERE j.commit_id=c.commit_id) AS m,(SELECT COUNT(*) FROM prediction_change_journal j WHERE j.commit_id=c.commit_id AND j.kind=\'commit\') AS k FROM prediction_change_commit c WHERE c.stream=? AND c.generation>? ORDER BY c.generation LIMIT ?',[stream,at,limit]]],meter);
  for(const r of rows){
   if(num(r.g)!==at+1){problems.push({stream,code:'generation_gap',expected:at+1,found:num(r.g)});break;}
   if(num(r.m)!==num(r.n)+1||num(r.k)!==1){problems.push({stream,code:'group_incomplete',generation:num(r.g)});break;}
   at=num(r.g);
  }
  verified[stream]=at;
  if(!problems.some(p=>p.stream===stream)&&at<target&&rows.length<limit)problems.push({stream,code:'counter_without_commit',expected:at+1,counter:target});
 }
 const complete=STREAMS.every(s=>verified[s]===control.counters[s]);
 return {ok:problems.length===0,complete,problems,checkpoint:{passId,verified,stamp:stampOf(passId,verified)},
  bound:{passId,counters:control.counters,journalHigh:control.journalHigh,fenceEpoch:control.fenceEpoch}};
}

// One bounded journal page. The cursor must sit on a group boundary (0, the activation point or a commit marker).
// Review P1.3: a page may end MID-GROUP (a legal commit group larger than the page — e.g. a 600-record queue prune —
// must remain consumable; trimming to the last marker would refuse it forever). The page therefore returns rows as
// read and reports `boundary` (true when the page is empty or ends on a commit marker). Acknowledgement stays
// boundary-only: `advance` refuses a mid-group page end, `resumePass`/`completion` already require the ack to end
// on a real commit marker, so a consumer accumulates pages until a boundary page and only then may ack/apply.
export async function readJournalPage(db,{afterSeq,limit,meter}){
 if(!Number.isInteger(afterSeq)||afterSeq<0)throw failed('journal_cursor','afterSeq');
 if(!Number.isInteger(limit)||limit<2||limit>MAX_PAGE)throw failed('journal_limit','2..'+MAX_PAGE);
 const [rows]=await run(db,[
  ['SELECT seq,commit_id AS commitId,family,event_key AS eventKey,kind,evidence_digest AS evidenceDigest,evidence_json AS evidenceJson FROM prediction_change_journal WHERE seq>? ORDER BY seq LIMIT ?',[afterSeq,limit]],
 ],meter);
 let out=rows.map(r=>({...r,seq:num(r.seq)}));
 for(let i=0;i<out.length;i++)if(out[i].seq<=(i?out[i-1].seq:afterSeq))throw failed('journal_non_advancing',String(out[i].seq));
 const boundary=!out.length||out[out.length-1].kind==='commit';
 return {afterSeq,rows:out,nextSeq:out.length?out[out.length-1].seq:afterSeq,full:out.length===limit,boundary};
}

// ---- Pass identity and the P8 ledger acknowledgement INTERFACE ------------------------------------------------------------------------------------------------------------------------
// P8 persists, durably and atomically with its ledger rows, `LedgerAck = {passId, appliedSeq, lastCommitId}`: the end of the last commit group it applied. This module CONSUMES that
// acknowledgement and checks it against facts it can read (same pass, the page it covers, and that `lastCommitId` is the commit marker at `appliedSeq` in the journal). It does NOT verify that the
// ledger really persisted anything; that guarantee is P8's, and the integration is tested there. A fixture below (`memoryLedger` in the test) shows the contract with a persisted row.
export const passIdOf=control=>digestOf({a:control.activatedSeq,b:control.baselines});
export const startPass=control=>({passId:passIdOf(control),afterSeq:control.activatedSeq,appliedSeq:control.activatedSeq,lastCommitId:null});
export function advance(checkpoint,page,ack){
 if(!page.rows.length)return checkpoint;
 if(page.afterSeq!==checkpoint.afterSeq)throw failed('page_not_at_cursor','the page was read from '+page.afterSeq+' but the cursor is '+checkpoint.afterSeq+': a page may not be skipped');
 if(!page.boundary||page.rows.at(-1).kind!=='commit')throw failed('ack_not_on_group_boundary','the page ends inside a commit group: accumulate pages until a boundary page before acknowledging');
 if(!ack||ack.passId!==checkpoint.passId)throw failed('foreign_ack');
 const last=page.rows[page.rows.length-1];
 if(ack.appliedSeq!==page.nextSeq||ack.lastCommitId!==last.commitId)throw failed('ack_not_page_end','the ledger has not durably applied exactly this page');
 return {...checkpoint,afterSeq:page.nextSeq,appliedSeq:ack.appliedSeq,lastCommitId:ack.lastCommitId};
}
export async function resumePass(db,checkpoint,control,ack){
 if(!checkpoint||checkpoint.passId!==passIdOf(control))throw failed('pass_identity','the journal was re-activated: restart from the new activation and re-run the baseline');
 if(!ack||ack.passId!==checkpoint.passId)throw failed('foreign_ack');
 if(!Number.isInteger(ack.appliedSeq)||ack.appliedSeq<checkpoint.appliedSeq)throw failed('ledger_behind_checkpoint','resume from the ledger');
 if(ack.appliedSeq>control.journalHigh)throw failed('ack_ahead_of_journal');
 if(ack.appliedSeq>control.activatedSeq){
  const [row]=(await run(db,[['SELECT kind,commit_id AS commitId FROM prediction_change_journal WHERE seq=?',[ack.appliedSeq]]]))[0];
  if(!row||row.kind!=='commit'||row.commitId!==ack.lastCommitId)throw failed('ack_not_on_group_boundary','the acknowledgement ends inside a group or names another commit');
 }
 return {...checkpoint,afterSeq:ack.appliedSeq,appliedSeq:ack.appliedSeq,lastCommitId:ack.lastCommitId??null};
}
export const applyPlan=(page,appliedSeq)=>page.rows.filter(r=>r.seq>appliedSeq&&r.kind!=='commit');

// P11 stamps its final parity result with the state it was computed under (`parityBinding(control)`, read at parity time). Completion compares that binding with its FRESH closing read, so a
// change between parity and completion (a Film merge, a retirement, a counter step) is refused instead of being certified against the new facts. The parity result itself (done, digest) is
// P11's output and is consumed, not verified, here.
export const parityBinding=control=>({passId:passIdOf(control),counters:control.counters,journalHigh:control.journalHigh,fenceEpoch:control.fenceEpoch,identity:digestOf([control.identity.films,control.identity.facts,control.identityChunks]),cohorts:digestOf([control.intents,control.cohorts,control.stage])});
const sameBinding=(a,b)=>a&&b&&digestOf(a)===digestOf(b);

// Completion needs ALL of: the same pass; journal active; the fenced marker with no new-authority commit; a LedgerAck equal to the journal high-water and a real commit marker; coverage
// complete AND bound to the same epoch, counters and journal high as the closing read; a final parity result bound to the same read-set; and an identity scope covered completely. The
// identity read-set is read in chunks of at most MAX_ADDRESSED_FILMS Films: the whole parity scope must be covered (`identityScope.covered === total`); no subset is claimed as exact.
export async function completion(db,checkpoint,{ack,coverage,finalParity,films=[],identityScope,meter}={}){
 const all=[...new Set(films)].sort(),chunks=[];
 for(let i=0;i<all.length;i+=MAX_ADDRESSED_FILMS)chunks.push(all.slice(i,i+MAX_ADDRESSED_FILMS));
 const control=await readControl(db,{films:chunks[0]||[],meter});
 control.identityChunks=[];
 for(const chunk of chunks.slice(1))control.identityChunks.push(await readIdentity(db,chunk,{meter}));
 const reasons=[];
 if(checkpoint.passId!==passIdOf(control))reasons.push('pass_identity');
 if(!control.journalActive)reasons.push('journal_inactive');
 if(control.state!=='fenced')reasons.push('old_writers_not_fenced');
 if(control.newCommits!==0)reasons.push('new_authority_already_committed');
 let ackOk=!!ack&&ack.passId===checkpoint.passId&&ack.appliedSeq===control.journalHigh&&checkpoint.appliedSeq===control.journalHigh;
 if(ackOk&&control.journalHigh>control.activatedSeq){
  const [row]=(await run(db,[['SELECT kind,commit_id AS commitId FROM prediction_change_journal WHERE seq=?',[control.journalHigh]]],meter))[0];
  ackOk=!!row&&row.kind==='commit'&&row.commitId===ack.lastCommitId;
 }
 if(!ackOk)reasons.push('ledger_not_acknowledged_to_high_water');
 const bound={passId:passIdOf(control),counters:control.counters,journalHigh:control.journalHigh,fenceEpoch:control.fenceEpoch};
 if(!coverage||!coverage.ok||!coverage.complete)reasons.push('coverage_incomplete');
 else if(!sameBinding(coverage.bound,bound))reasons.push('stale_coverage');
 if(!finalParity||finalParity.done!==true||typeof finalParity.digest!=='string'||!finalParity.bound)reasons.push('final_parity_missing');
 else if(!sameBinding(finalParity.bound,parityBinding(control)))reasons.push('stale_parity');
 if(!identityScope||!Number.isInteger(identityScope.total)||identityScope.covered!==identityScope.total||identityScope.total!==all.length)reasons.push('identity_scope_incomplete');
 return {exact:reasons.length===0,reasons,control,completionToken:reasons.length?null:{passId:checkpoint.passId,control,parity:finalParity.digest}};
}

// P11 puts this at the FRONT of its flip batch. Every comparison is an exact fact of the token: the marker row, aux and domain mode and counters, recovery revision, journal high-water, held
// stage rows, active intents and cohorts by payload, and EVERY identity chunk's read-set (marker, Film rows, redirects, revisions, claims, competing claims by typed pair, retirement ledger).
// Any moved or missing row yields 0, the CAS CHECK fails, and the whole flip batch rolls back in the same batch.
export function completionFence(token){
 if(!token?.control)throw failed('completion_token');
 const c=token.control;
 const out=[
  cas('COUNT(*) FROM prediction_migration_control WHERE id=1 AND state=\'fenced\' AND journal_active=1 AND activated_seq=? AND main_gen0=? AND aux_gen0=? AND recovery_rev0=? AND fence_epoch=? AND new_commits=0',[c.activatedSeq,c.baselines.main,c.baselines.aux,c.baselines.recovery,c.fenceEpoch]),
  cas('(SELECT COALESCE(MAX(seq),0) FROM prediction_change_journal)=?',[c.journalHigh]),
  cas('COUNT(*) FROM prediction_domain_authority WHERE id=1 AND mode=? AND generation=?',[c.modes.main,c.counters.main]),
  cas('COUNT(*) FROM prediction_aux_authority WHERE id=1 AND mode=? AND generation=?',[c.modes.aux,c.counters.aux]),
  cas('COUNT(*) FROM prediction_recovery_revision WHERE id=1 AND revision=?',[c.counters.recovery]),
  cas('(SELECT v FROM ('+STAGE_SQL+'))=?',[c.stage]),
 ];
  for(const name of ['intents','cohorts']){
  const def=PAGED[name];
  for(const pg of c[name])out.push(cas('(SELECT v FROM ('+pageSql(def,pg.after)+'))=?',[...(pg.after||[]),pg.json]));
  const lp=c[name].at(-1),last=lp?(lp.key||lp.after||null):null; // an empty terminal page (exact page multiple) has key:null: the suffix starts after ITS cursor, never over all rows
  out.push(cas('(SELECT COUNT(*) FROM '+def.from+(last?' AND ('+def.key.join(',')+') > ('+def.key.map(()=>'?').join(',')+')':'')+')=0',last||[]));
 }
 for(const chunk of [c.identity,...(c.identityChunks||[])])identityStatements(chunk.films).forEach(([sql,params],i)=>out.push(cas('(SELECT v FROM ('+sql+'))=?',[...params,chunk.facts[IDENTITY_NAMES[i]]])));
 return out;
}

// ---- Initial / final parity: a two-sided BOUNDED merge, resumable, a separate fenced proof (never a recurring sweep) -----------------------------------------------------------------------
export async function boundedParityPage({oldRange,ledgerRange,after,limit}){
 if(!Number.isInteger(limit)||limit<1||limit>MAX_PAGE)throw failed('parity_limit','1..'+MAX_PAGE);
 const o=await oldRange(after,limit),l=await ledgerRange(after,limit);
 for(const side of [o,l]){if(side.length>limit)throw failed('page_exceeds_limit');side.reduce((prev,r)=>{if(!(r.key>prev))throw failed('range_not_ascending',String(r.key));return r.key;},after);}
 let horizon=null;
 if(o.length===limit)horizon=o[o.length-1].key;
 if(l.length===limit)horizon=horizon===null||l[l.length-1].key<horizon?l[l.length-1].key:horizon;
 const inRange=r=>horizon===null||r.key<=horizon;
 const A=o.filter(inRange),B=l.filter(inRange),diffs=[];
 let i=0,j=0;
 while(i<A.length||j<B.length){
  if(j>=B.length||(i<A.length&&A[i].key<B[j].key)){diffs.push({key:A[i].key,kind:'added',after:A[i].digest});i++;}
  else if(i>=A.length||B[j].key<A[i].key){diffs.push({key:B[j].key,kind:'removed',before:B[j].digest});j++;}
  else{if(A[i].digest!==B[j].digest)diffs.push({key:A[i].key,kind:'changed',before:B[j].digest,after:A[i].digest});i++;j++;}
 }
 const done=horizon===null;
 return {diffs,next:done?null:horizon,done,readOld:o.length,readLedger:l.length};
}

// ---- The delivery split (boundaries the Coordinator registers as cards) ---------------------------------------------------------------------------------------------------------------------
export const TASK_SPLIT=Object.freeze([
 {id:'S1',name:'Inert schema: migration-control row, commit and journal tables, triggers, the domain and aux mode widening; apply-ready migration and contract tests',dependsOn:[],gate:'schema apply is a separate L2 operation'},
 {id:'S1_APPLY',name:'Authorized apply of the S1 schema with read-back (a separate owner-gated operation)',dependsOn:['S1'],gate:'separate L2 schema apply'},
 {id:'S2',name:'Inert writer integration: guard first, commit head before the source mutation, events last, in every old writer (main submit/run, retry settle, queue rebuild, profile, aux, recovery)',dependsOn:['S1'],gate:'deploy only AFTER S1_APPLY is read back (a guard against an absent schema fails closed); inert while journal_active=0'},
 {id:'P18',name:'Consumer, checkpoint, acknowledged completion and fence (this module); verified against the S1/S2 contracts before Done',dependsOn:[],gate:'dormant; Done only after S1/S2 contracts are verified'},
 {id:'ENABLE',name:'Authorized journal enable with read-back, before the first P8 snapshot',dependsOn:['S1_APPLY','S2'],gate:'separate L2 operation; prerequisite of P8, not of P18 Done'},
 {id:'P11',name:'Fence and closure, reversible until the first new-authority commit',dependsOn:['P18','ENABLE'],gate:'P11 L3'},
 {id:'RETIRE',name:'Retire the journal, the control table and the writer guards',dependsOn:['P11'],gate:'P12/P13 after acceptance'},
]);
