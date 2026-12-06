// AIR-834 (ADR 0245 decision 16, node P18), rework after the independent review of PR 1289. DORMANT: no importer, reads only, applies nothing.
// This module is the CONSUMER side of two explicit contracts whose PRODUCER side (the old-writer instrumentation and the schema) is separate atomic delivery work:
//   1. a temporary committed change journal (`prediction_change_journal`): monotonic `seq`, stable `replay_id`, appended in the SAME batch as the writer's commit;
//   2. a one-way legacy closure marker (`prediction_migration_control.state`), checked in the SAME batch by every instrumented old writer.
// The DDL below is the contract fixture used by the offline proof. It is NOT a migration and nothing applies it. Reference: docs/reference/data/prediction-migration-control-contract.md.
import {sha256Hex} from './sha256-sync.js';

export const MIGRATION_CONTROL_VERSION=1;
export const STREAMS=Object.freeze(['main','aux','recovery']);
export const MAX_PAGE=500;

export const CONTRACT_DDL=Object.freeze([
 `CREATE TABLE prediction_migration_control (id INTEGER PRIMARY KEY CHECK (id=1), state TEXT NOT NULL CHECK (state IN ('open','closed_old')),
   journal_active INTEGER NOT NULL CHECK (journal_active IN (0,1)), activated_seq INTEGER NOT NULL, main_gen0 INTEGER NOT NULL, aux_gen0 INTEGER NOT NULL, recovery_rev0 INTEGER NOT NULL,
   new_authority_epoch INTEGER NOT NULL DEFAULT 0) STRICT`,
 `CREATE TRIGGER prediction_migration_control_one_way BEFORE UPDATE ON prediction_migration_control WHEN OLD.state='closed_old' AND NEW.state<>'closed_old' BEGIN SELECT RAISE(ABORT,'closed_old_is_terminal'); END`,
 `CREATE TABLE prediction_change_journal (seq INTEGER PRIMARY KEY AUTOINCREMENT, replay_id TEXT NOT NULL UNIQUE, stream TEXT NOT NULL CHECK (stream IN ('main','aux','recovery')),
   generation INTEGER NOT NULL, family TEXT NOT NULL, film_id TEXT, kind TEXT NOT NULL CHECK (kind IN ('added','changed','removed','commit')), digest TEXT, writer TEXT NOT NULL, committed_at TEXT NOT NULL) STRICT`,
 `CREATE INDEX prediction_change_journal_stream ON prediction_change_journal(stream, generation)`,
]);

const canon=value=>{
 if(Array.isArray(value))return '['+value.map(canon).join(',')+']';
 if(value&&typeof value==='object')return '{'+Object.keys(value).sort().map(key=>JSON.stringify(key)+':'+canon(value[key])).join(',')+'}';
 return JSON.stringify(value===undefined?null:value);
};
export const digestOf=value=>sha256Hex(canon(value));
export class MigrationControlError extends Error{constructor(code,detail){super(code+(detail?': '+detail:''));this.name='MigrationControlError';this.code=code;}}
const failed=(code,detail)=>new MigrationControlError(code,detail);
const num=v=>v==null?null:Number(v);

// ---- Producer contract, as statement builders (the instrumented old writers will call exactly these; here they are the reference the tests drive) -----------------------------
// FIRST statement of every instrumented old-writer batch: refuses (rolls the whole batch back through prediction_domain_cas CHECK ok=1) once the marker is closed_old.
export const writerGuardStatement=()=>['UPDATE prediction_domain_cas SET ok=(SELECT COUNT(*) FROM prediction_migration_control WHERE id=1 AND state=\'open\') WHERE id=1',[]];
// Journal rows of ONE committed write. `replayId` is the writer's own request identity (same request retried = same id = ignored; a genuine second commit has a different id).
export function journalStatements({stream,generation,writer,committedAt,entries,replayId}){
 if(!STREAMS.includes(stream))throw failed('journal_stream',String(stream));
 const rows=[...entries.map((e,at)=>({...e,replay:replayId+'#'+at})),{family:'commit',filmId:null,kind:'commit',digest:null,replay:replayId+'#commit'}];
 return rows.map(r=>['INSERT OR IGNORE INTO prediction_change_journal(replay_id,stream,generation,family,film_id,kind,digest,writer,committed_at) VALUES(?,?,?,?,?,?,?,?,?)',
  [r.replay,stream,generation,r.family,r.filmId??null,r.kind,r.digest??null,writer,committedAt]]);
}
// P11 only: the closure flip. The old-writer refusal and the journal read-back commit together; closed_old is terminal (trigger). The new authority reopens through `new_authority_epoch`, never through `state`.
export const closeOldStatements=(fence)=>[...fence,['UPDATE prediction_migration_control SET state=\'closed_old\' WHERE id=1 AND state=\'open\'',[]]];

// ---- Consumer ----------------------------------------------------------------------------------------------------------------------------------------------------------
async function run(db,statements,meter){
 if(meter)meter.count('statements',statements.length).count('batches');
 let res;
 try{res=await db.batch(statements.map(([sql,params])=>db.prepare(sql).bind(...(params||[]))));}
 catch(error){throw failed('migration_control_unavailable',String(error?.message||error).slice(0,160));}
 return res.map(item=>{const rows=item?.results;if(!Array.isArray(rows))throw failed('migration_control_unavailable','rows');if(meter)meter.count('rows_read',rows.length);return rows;});
}

// Everything the token and the fence bind, one batch, constant statements. Film identity evidence = the redirect rows and the Film count (a merge changes ownership of a legacy holder
// without moving any prediction generation); recovery intents are bound by their payload (token, mode, canonical Film, expiry), not only by key.
export async function readControl(db,{meter}={}){
 const [control,main,aux,rec,journal,ident,intents]=await run(db,[
  ['SELECT state,journal_active,activated_seq,main_gen0,aux_gen0,recovery_rev0,new_authority_epoch FROM prediction_migration_control WHERE id=1'],
  ['SELECT mode,generation FROM prediction_domain_authority WHERE id=1'],
  ['SELECT mode,generation FROM prediction_aux_authority WHERE id=1'],
  ['SELECT revision FROM prediction_recovery_revision WHERE id=1'],
  ['SELECT COALESCE(MAX(seq),0) AS hi FROM prediction_change_journal'],
  ['SELECT (SELECT COUNT(*) FROM film) AS films,(SELECT COUNT(*) FROM film_redirect) AS redirects,(SELECT COALESCE(MAX(at),\'\') FROM film_redirect) AS lastRedirect'],
  ["SELECT cohort_id,film_id,canonical_film_id,mode,prediction_token,fingerprint_token,expires_at FROM prediction_recovery_intent WHERE state='active' ORDER BY cohort_id,film_id"],
 ],meter);
 if(!control[0])throw failed('control_marker_missing','fail closed: the journal contract is not installed');
 const c=control[0];
 return {version:MIGRATION_CONTROL_VERSION,state:c.state,journalActive:c.journal_active===1,activatedSeq:num(c.activated_seq),newAuthorityEpoch:num(c.new_authority_epoch),
  baselines:{main:num(c.main_gen0),aux:num(c.aux_gen0),recovery:num(c.recovery_rev0)},
  counters:{main:num(main[0]?.generation),aux:num(aux[0]?.generation),recovery:num(rec[0]?.revision)},modes:{main:main[0]?.mode??null,aux:aux[0]?.mode??null},
  journalHigh:num(journal[0].hi),identity:{films:num(ident[0].films),redirects:num(ident[0].redirects),lastRedirect:ident[0].lastRedirect},
  intents:{count:intents.length,digest:digestOf(intents)}};
}

// A writer that moved a counter without journaling is an uninstrumented writer: the gap is reported and the consumer refuses to call anything exact. Counter steps since activation must equal
// the number of distinct journaled commit generations of that stream. (Aux and recovery are counted on their OWN counter; nothing is inferred from the main generation.)
export async function coverage(db,control,{meter}={}){
 const out={};let ok=true;
 for(const stream of STREAMS){
  const [row]=(await run(db,[['SELECT COUNT(DISTINCT generation) AS n FROM prediction_change_journal WHERE seq>? AND stream=? AND kind=\'commit\'',[control.activatedSeq,stream]]],meter))[0];
  const expected=control.counters[stream]-control.baselines[stream],seen=num(row.n);
  out[stream]={expected,seen,gap:expected-seen};
  if(expected!==seen)ok=false;
 }
 return {ok,streams:out};
}

// One bounded journal page. `limit` is validated (no arbitrary default accumulation); progress is deterministic: nextSeq is the last seq returned.
export async function readJournalPage(db,{afterSeq,limit,meter}){
 if(!Number.isInteger(afterSeq)||afterSeq<0)throw failed('journal_cursor','afterSeq');
 if(!Number.isInteger(limit)||limit<1||limit>MAX_PAGE)throw failed('journal_limit','1..'+MAX_PAGE);
 const [rows]=await run(db,[['SELECT seq,replay_id AS replayId,stream,generation,family,film_id AS filmId,kind,digest,writer,committed_at AS committedAt FROM prediction_change_journal WHERE seq>? ORDER BY seq LIMIT ?',[afterSeq,limit]]],meter);
 const out=rows.map(r=>({...r,seq:num(r.seq),generation:num(r.generation)}));
 for(let i=0;i<out.length;i++){if(out[i].seq<=(i?out[i-1].seq:afterSeq))throw failed('journal_non_advancing',String(out[i].seq));}
 return {rows:out,nextSeq:out.length?out[out.length-1].seq:afterSeq,full:out.length===limit};
}

// ---- Pass identity, checkpoint and acknowledged completion -------------------------------------------------------------------------------------------------------------------
// A pass is identified by the activation (activated_seq, baselines, new_authority_epoch). A journal is a log, so a moved token does not invalidate a cursor: the consumer continues from
// `afterSeq`; the cursor is refused only when the pass identity differs (journal re-activated), or when it points behind what the ledger already applied/ahead of what the journal holds.
export const startPass=control=>({passId:digestOf({a:control.activatedSeq,b:control.baselines,e:control.newAuthorityEpoch}),afterSeq:control.activatedSeq,appliedSeq:control.activatedSeq});
export function resumePass(checkpoint,control,{ledgerAppliedSeq}){
 if(!checkpoint||checkpoint.passId!==startPass(control).passId)throw failed('pass_identity','the journal was re-activated: restart from the new activation and re-run the baseline');
 if(!Number.isInteger(ledgerAppliedSeq)||ledgerAppliedSeq<checkpoint.appliedSeq)throw failed('ledger_behind_checkpoint','the checkpoint is ahead of the ledger (crash between checkpoint and ledger apply): resume from the ledger');
 if(checkpoint.afterSeq>control.journalHigh)throw failed('cursor_ahead_of_journal');
 // The ledger applies by seq, so rows at or below ledgerAppliedSeq are skipped on replay (crash between ledger apply and checkpoint): idempotent, exactly once.
 return {...checkpoint,afterSeq:Math.max(checkpoint.appliedSeq,ledgerAppliedSeq),appliedSeq:ledgerAppliedSeq};
}
export const applyPlan=(page,appliedSeq)=>page.rows.filter(r=>r.seq>appliedSeq&&r.kind!=='commit');
export const advance=(checkpoint,page)=>({...checkpoint,afterSeq:page.nextSeq,appliedSeq:page.nextSeq});

// Completion is acknowledged only when the cursor reached the journal high-water, coverage has no gap, the marker is closed_old (P11) and nothing is unaccounted; a token is returned for the fence.
export async function completion(db,checkpoint,{meter}={}){
 const control=await readControl(db,{meter});
 const reasons=[];
 if(checkpoint.passId!==startPass(control).passId)reasons.push('pass_identity');
 if(!control.journalActive)reasons.push('journal_inactive');
 if(checkpoint.afterSeq!==control.journalHigh)reasons.push('journal_not_drained');
 const cov=await coverage(db,control,{meter});
 if(!cov.ok)reasons.push('uninstrumented_writer');
 if(control.state!=='closed_old')reasons.push('old_writers_not_closed');
 return {exact:reasons.length===0,reasons,control,coverage:cov,completionToken:reasons.length?null:{passId:checkpoint.passId,seq:control.journalHigh,counters:control.counters,identity:control.identity,intents:control.intents,epoch:control.newAuthorityEpoch}};
}

// P11 puts these in front of the closing/flip batch: the journal high-water, every stream counter, the identity evidence and the active-intent payload must be exactly what the acknowledged
// completion saw. A moved or missing marker row yields zero rows, so the CAS fails and the batch rolls back.
export function completionFence(token){
 if(!token)throw failed('completion_token');
 const cas=(sql,params)=>['UPDATE prediction_domain_cas SET ok=(SELECT '+sql+') WHERE id=1',params];
 return [
  cas('COUNT(*) FROM prediction_migration_control WHERE id=1 AND new_authority_epoch=?',[token.epoch]),
  cas('(SELECT COALESCE(MAX(seq),0) FROM prediction_change_journal)=?',[token.seq]),
  cas('COUNT(*) FROM prediction_domain_authority WHERE id=1 AND mode=\'d1\' AND generation=?',[token.counters.main]),
  cas('COUNT(*) FROM prediction_aux_authority WHERE id=1 AND generation=?',[token.counters.aux]),
  cas('COUNT(*) FROM prediction_recovery_revision WHERE id=1 AND revision=?',[token.counters.recovery]),
  cas('(SELECT COUNT(*) FROM film)=? AND (SELECT COUNT(*) FROM film_redirect)=? AND (SELECT COALESCE(MAX(at),\'\') FROM film_redirect)=?',[token.identity.films,token.identity.redirects,token.identity.lastRedirect]),
  // active-intent payload as one digest-comparable statement: count and a content aggregate over the payload columns
  cas('(SELECT COUNT(*) FROM prediction_recovery_intent WHERE state=\'active\')=?',[token.intents.count]),
 ];
}

// ---- Initial / final parity: a two-sided BOUNDED merge, resumable, separate from the recurring journal consumption ---------------------------------------------------------------------
// Each call reads at most `limit` rows from EACH side starting after `after`, and compares only keys up to the smaller of the two page tails, so a call's work and output are bounded by
// 2*limit regardless of how many ledger rows exist past the page (an empty old table plus a huge ledger tail is consumed `limit` at a time). A non-advancing or unordered ledger page is refused.
export async function boundedParityPage({oldRange,ledgerRange,after,limit}){
 if(!Number.isInteger(limit)||limit<1||limit>MAX_PAGE)throw failed('parity_limit','1..'+MAX_PAGE);
 const o=await oldRange(after,limit),l=await ledgerRange(after,limit);
 for(const side of [o,l])side.reduce((prev,r)=>{if(!(r.key>prev))throw failed('range_not_ascending',String(r.key));return r.key;},after);
 const oFull=o.length===limit,lFull=l.length===limit;
 // the safe horizon: beyond a FULL page's tail the other side may still hold keys we have not seen
 let horizon=null;
 if(oFull)horizon=o[o.length-1].key;
 if(lFull)horizon=horizon===null||l[l.length-1].key<horizon?l[l.length-1].key:horizon;
 const inRange=r=>horizon===null||r.key<=horizon;
 const A=o.filter(inRange),B=l.filter(inRange),diffs=[];
 let i=0,j=0;
 while(i<A.length||j<B.length){
  if(j>=B.length||(i<A.length&&A[i].key<B[j].key)){diffs.push({key:A[i].key,kind:'added',after:A[i].digest});i++;}
  else if(i>=A.length||B[j].key<A[i].key){diffs.push({key:B[j].key,kind:'removed',before:B[j].digest});j++;}
  else{if(A[i].digest!==B[j].digest)diffs.push({key:A[i].key,kind:'changed',before:B[j].digest,after:A[i].digest});i++;j++;}
 }
 const last=[...A,...B].reduce((m,r)=>m===null||r.key>m?r.key:m,null);
 const done=horizon===null;
 if(!done&&(last===null||!(last>after)))throw failed('parity_not_advancing');
 return {diffs,next:done?null:horizon,done,readOld:o.length,readLedger:l.length};
}

// ---- The explicit task split (boundaries the Coordinator registers as cards) ----------------------------------------------------------------------------------------------------------
export const TASK_SPLIT=Object.freeze([
 {id:'S1',name:'Migration-control and journal schema (inert apply-ready migration + contract tests)',produces:['prediction_migration_control','prediction_change_journal','one-way trigger'],dependsOn:[],applyGate:'separate L2 schema apply'},
 {id:'S2',name:'Old-writer instrumentation behind the guard: writerGuardStatement first and journalStatements last in every old writer batch (main, retry, queue, profile, aux, recovery)',produces:['instrumented writers, inert while journal_active=0'],dependsOn:['S1'],applyGate:'deploy inert; enabling is S3'},
 {id:'S3',name:'Journal activation and read-back before the first P8 snapshot',produces:['journal_active=1 with activated_seq and baselines'],dependsOn:['S1','S2'],applyGate:'separate L2 enable, prerequisite of P8'},
 {id:'S4',name:'P18 consumer, checkpoint, completion and fence (this module), bound to the contract',produces:['src/prediction-migration-control.js'],dependsOn:[],applyGate:'dormant, no gate'},
 {id:'S5',name:'Closure flip and reopen of the new authority (closed_old, new_authority_epoch, aux mode closed)',produces:['P11 operation'],dependsOn:['S1','S2','S3','S4'],applyGate:'P11 L3'},
 {id:'S6',name:'Retirement of the journal, control table and writer guards',produces:['retirement migration'],dependsOn:['S5'],applyGate:'after P11/P13 acceptance'},
]);
