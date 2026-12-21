// AIR-834 (ADR 0245 decision 16, node P18). DORMANT: nothing in the Worker, the runner, a route or an MCP tool imports this module, it only reads, and it applies nothing.
// It is the offline mechanism that P8 (shadow backfill, incremental reconciliation) and P11 (fenced cutover) will call. Contract and evidence:
// docs/reference/data/prediction-change-capture.md and docs/evidence/prediction/air-834-p18-change-capture-and-closure-2026-12-05.md.
//
// What it does
//   1. `captureToken` reads the snapshot token of the OLD authority in ONE batch (one consistent snapshot) with a constant number of statements, whatever the catalog size.
//   2. `catchUp` enumerates what changed since a token. Control families with their own marker (queue generation, recovery revision, stage revision, leases, authority generations)
//      are compared by that marker. Per-Film facts (pointer, fingerprint, lineage) have NO per-row change marker in the old schema, so they are enumerated by a keyset merge join of
//      the old rows against the shadow ledger (the source digest per key that P8 records), page by page. Cost is rows read (reported, not capped); nothing decodes a document per Film.
//   3. `finalFenceGuard` builds the compare-and-swap statements that P11 puts in front of its marker flip, so the flip commits only if nothing the catch-up compared has moved.
//
// What it does not do: it does not close, drain, flip or write anything, and it adds no marker or column to an old writer (see the writer inventory and the decision record in the reference).
import {sha256Hex} from './sha256-sync.js';

export const CHANGE_CAPTURE_VERSION=1;
export const CLOSURE_PHASES=Object.freeze(['stop_new_work','drain_in_flight','bump_lease_epoch','close_commit_gate','close_old_writers','catch_up','baseline_coverage','final_parity','flip_marker','reopen_writers']);
// The control families the final catch-up must carry (ADR 0245 decision 16, section "Cutover protocol"); the P0 fixture names them the same way.
export const CATCH_UP_SET=Object.freeze(['versions','retry_or_hold','recovery_intents','recovery_revision','stage','manifests','leases','epoch']);

// ---- Inventory of what the old authority holds and how a change of it can be seen -------------------------------------------------------------------------------
// `marker`: how a change is detected. `keyed_row_digest` = no per-row marker exists, rows are compared to the ledger by key; `queue_generation` = one counter, the document is decoded ONCE per catch-up;
// `revision` / `generation` / `lease_token` = an existing counter or token; `count_and_max` = create-only rows.
export const CHANGE_FAMILIES=Object.freeze([
 {id:'pointer',catchUp:'versions',tables:['prediction_pointer'],marker:'keyed_row_digest',key:'film_id',note:'current version pointer; savePredictions deletes and reinserts the Film rows in one batch'},
 {id:'lineage',catchUp:'versions',tables:['prediction_lineage'],marker:'keyed_row_digest',key:'film_id+replaced_at',note:'replaced versions of a Film, bounded by the 80-row history limit'},
 {id:'fingerprint',catchUp:'versions',tables:['prediction_fingerprint'],marker:'keyed_row_digest',key:'film_id',note:'ONE row per Film, overwritten in place: a same-content regeneration is visible only as a moved generated_at, and k regenerations between two observations are indistinguishable from one (named gap G1)'},
 {id:'retry_or_hold',catchUp:'retry_or_hold',tables:['prediction_queue'],marker:'queue_generation',key:'film_id',note:'retry records live inside the queue document; one decode per catch-up, never per Film'},
 {id:'recovery_revision',catchUp:'recovery_revision',tables:['prediction_recovery_revision'],marker:'revision',key:'id=1',note:'moves forward on every confirm or cancel'},
 {id:'recovery_intents',catchUp:'recovery_intents',tables:['prediction_recovery_intent'],marker:'active_digest',key:'cohort_id+film_id',note:'an intent settles without moving the revision, so the active set is compared as well'},
 {id:'stage',catchUp:'stage',tables:['prediction_batch_stage_head','prediction_batch_stage'],marker:'revision',key:'film_id',note:'held evidence (at most 10 rows); never discarded, preserved by digest or drained'},
 {id:'manifests',catchUp:'manifests',tables:['prediction_run_manifest'],marker:'count_and_max',key:'run_id',note:'create-only'},
 {id:'leases',catchUp:'leases',tables:['prediction_lease'],marker:'lease_token',key:'name',note:'runner and writer lease; the token changes on every lease write'},
 {id:'epoch',catchUp:'epoch',tables:['prediction_lease'],marker:'lease_document',key:'runner',note:'ownership epoch inside the runner lease document'},
 {id:'profile',catchUp:null,tables:['prediction_profile'],marker:'profile_generation',key:'version',note:'not in the catch-up set of the cutover; reported so a profile publication during the window is seen'},
]);

// ---- Writers of the old authority (traced from src/enrichment.js, src/prediction-d1.js, src/prediction-aux-d1.js, src/prediction-recovery-intent.js) ---------------------------------
// `guard`: what refuses a stale writer INSIDE its own D1 batch. `commit_guard` = the lease row must still name the run, epoch and submit-gate token (a stale owner writes nothing, the batch is rolled
// back); `generation_cas` = only the authority generation compare-and-swap (stops a writer in flight when the generation moves, does not stop a writer that reads the new generation afterwards);
// `revision_cas`, `lease_cas`, `run_not_superseded` = the named counter or row. `stoppedByLeaseEpochGate` is the answer the closure depends on.
export const OLD_WRITERS=Object.freeze([
 {id:'batch_submit_fingerprint',source:'src/enrichment.js writeFingerprint, called only from batchSubmitItem through batchGuardedCommit',writes:['fingerprint'],guard:'commit_guard',stoppedByLeaseEpochGate:true},
 {id:'batch_submit_prediction',source:'src/enrichment.js batchSubmitItem (saveJSON predictions.json under batchGuardedCommit)',writes:['pointer','lineage','stage'],guard:'commit_guard',stoppedByLeaseEpochGate:true},
 {id:'batch_run_and_aux',source:'src/enrichment.js savePredictionRun with the batch commit guard; src/prediction-aux-d1.js guardsFor (stage, sources, manifest, outbox)',writes:['stage','manifests'],guard:'commit_guard',stoppedByLeaseEpochGate:true},
 {id:'stop_run_record',source:'src/enrichment.js stop path (savePredictionRun with runNotSupersededGuard)',writes:[],guard:'run_not_superseded',stoppedByLeaseEpochGate:false,note:'a run record; not a parity subject'},
 {id:'runner_lease',source:'src/prediction-d1.js writeLease / leaseStatements',writes:['leases','epoch'],guard:'lease_cas',stoppedByLeaseEpochGate:false,note:'the lease is what the closure takes; start refuses while a live lease exists'},
 {id:'retry_settle',source:'src/enrichment.js settleRunRetries, recordRunRetries and the submit failure path through mutatePredictionQueue and writeQueue with the plain env',writes:['retry_or_hold'],guard:'generation_cas',stoppedByLeaseEpochGate:false,note:'no commit guard: it cannot be refused by the epoch or the gate, only made impossible by draining first and detected by the queue generation (decision G2)'},
 {id:'queue_rebuild',source:'src/enrichment.js refreshPredictionQueue (EPG commit tail, epg_scan, profile_updated, resolver_checkpoint, queue/reconcile, reconcilePredictionOrdering)',writes:['retry_or_hold'],guard:'generation_cas',stoppedByLeaseEpochGate:false,note:'derived queue, but boundRetryRecords prunes retry records of Films that left the catalog, so it can change control state'},
 {id:'profile_publish',source:'src/prediction-d1.js saveProfile',writes:['profile'],guard:'generation_cas',stoppedByLeaseEpochGate:false},
 {id:'recovery_confirm_cancel',source:'src/prediction-recovery-intent.js (confirm, cancel)',writes:['recovery_revision','recovery_intents'],guard:'revision_cas',stoppedByLeaseEpochGate:false,note:'owner action; the revision moves on every one'},
]);

// ---- helpers --------------------------------------------------------------------------------------------------------------------------------------------------------
const canon=value=>{
 if(Array.isArray(value))return '['+value.map(canon).join(',')+']';
 if(value&&typeof value==='object')return '{'+Object.keys(value).sort().map(key=>JSON.stringify(key)+':'+canon(value[key])).join(',')+'}';
 return JSON.stringify(value===undefined?null:value);
};
export const digestOf=value=>sha256Hex(canon(value));
export class ChangeCaptureError extends Error{constructor(code,detail){super(code+(detail?': '+detail:''));this.name='ChangeCaptureError';this.code=code;}}
const failed=(code,detail)=>new ChangeCaptureError(code,detail);
const num=value=>value==null?null:Number(value);

function counted(meter){
 return {
  async batch(db,statements){
   if(meter)meter.count('statements',statements.length).count('batches');
   let results;
   try{results=await db.batch(statements.map(([sql,params])=>db.prepare(sql).bind(...(params||[]))));}
   catch(error){throw failed('change_capture_unavailable',String(error?.message||error).slice(0,160));}
   if(!Array.isArray(results)||results.length!==statements.length)throw failed('change_capture_unavailable','batch');
   return results.map(item=>{const rows=item?.results;if(!Array.isArray(rows))throw failed('change_capture_unavailable','rows');if(meter)meter.count('rows_read',rows.length);return rows;});
  },
  async all(db,sql,params=[]){
   if(meter)meter.count('statements').count('queries');
   let rows;
   try{rows=(await db.prepare(sql).bind(...params).all())?.results;}
   catch(error){throw failed('change_capture_unavailable',String(error?.message||error).slice(0,160));}
   if(!Array.isArray(rows))throw failed('change_capture_unavailable','rows');
   if(meter)meter.count('rows_read',rows.length);
   return rows;
  },
 };
}

// ---- 1. The snapshot token --------------------------------------------------------------------------------------------------------------------------------------
const TOKEN_READS=[
 ['SELECT mode, generation, queue_generation AS queueGeneration, profile_generation AS profileGeneration, writes FROM prediction_domain_authority WHERE id=1'],
 ['SELECT mode, generation FROM prediction_aux_authority WHERE id=1'],
 ['SELECT item_count AS itemCount, revision FROM prediction_batch_stage_head WHERE id=1'],
 ['SELECT film_id AS filmId, item_digest AS itemDigest, held_by_run_id AS heldBy FROM prediction_batch_stage ORDER BY position'],
 ['SELECT revision FROM prediction_recovery_revision WHERE id=1'],
 ["SELECT cohort_id AS cohortId, film_id AS filmId FROM prediction_recovery_intent WHERE state='active' ORDER BY cohort_id, film_id"],
 ["SELECT name, token, expires_at AS expiresAt, json_extract(document_json,'$.runId') AS runId, json_extract(document_json,'$.epoch') AS epoch, json_extract(document_json,'$.submitGate.token') AS gate FROM prediction_lease ORDER BY name"],
 ['SELECT COUNT(*) AS n, MAX(created_at) AS at FROM prediction_run_manifest'],
 ['SELECT run_id AS runId, updated_at AS updatedAt FROM prediction_run WHERE latest=1'],
];
// Reads the old authority's markers in one batch. The number of statements is fixed; the rows are bounded by the schema (stage at most 10, leases 2, active intents at most the recovery cap).
// The submit-gate token is never copied: only whether a gate is open and a digest of it, so a token or a report cannot be replayed as a gate.
export async function captureToken(db,{meter=null}={}){
 if(!db||typeof db.batch!=='function')throw failed('change_capture_unavailable','binding');
 const [authority,aux,head,stage,recovery,intents,leases,manifests,latest]=await counted(meter).batch(db,TOKEN_READS);
 const a=authority[0];
 if(!a||a.mode!=='d1')throw failed('change_capture_not_d1','the old authority is not served from d1');
 const body={
  version:CHANGE_CAPTURE_VERSION,
  authority:{mode:a.mode,writes:a.writes,generation:num(a.generation),queueGeneration:num(a.queueGeneration),profileGeneration:num(a.profileGeneration)},
  aux:aux[0]?{mode:aux[0].mode,generation:num(aux[0].generation)}:null,
  stage:{revision:head[0]?num(head[0].revision):null,itemCount:head[0]?num(head[0].itemCount):null,films:stage.map(row=>row.filmId),digest:digestOf(stage.map(row=>[row.filmId,row.itemDigest,row.heldBy??null]))},
  recovery:{revision:recovery[0]?num(recovery[0].revision):null,active:intents.length,activeDigest:digestOf(intents.map(row=>[row.cohortId,row.filmId]))},
  leases:Object.fromEntries(leases.map(row=>[row.name,{token:row.token,expiresAt:num(row.expiresAt),runId:row.runId??null,epoch:num(row.epoch),gateOpen:row.gate!=null&&row.gate!=='',gateDigest:row.gate?digestOf(String(row.gate)).slice(0,16):null}])),
  manifests:{count:num(manifests[0]?.n)??0,latestAt:manifests[0]?.at??null},
  latestRun:latest[0]?{runId:latest[0].runId,updatedAt:latest[0].updatedAt}:null,
 };
 return Object.freeze({...body,digest:digestOf(body)});
}

// Which control families moved between two tokens, by their own markers. O(1): no row is read.
export function compareTokens(since,now){
 const moved=[];
 const was=since.leases||{},is=now.leases||{};
 if(since.authority.queueGeneration!==now.authority.queueGeneration)moved.push('retry_or_hold');
 if(since.authority.profileGeneration!==now.authority.profileGeneration)moved.push('profile');
 if(since.recovery.revision!==now.recovery.revision)moved.push('recovery_revision');
 if(since.recovery.activeDigest!==now.recovery.activeDigest)moved.push('recovery_intents');
 if(since.stage.revision!==now.stage.revision||since.stage.digest!==now.stage.digest)moved.push('stage');
 if(since.manifests.count!==now.manifests.count||since.manifests.latestAt!==now.manifests.latestAt)moved.push('manifests');
 if(['runner','writer'].some(name=>(was[name]?.token??null)!==(is[name]?.token??null)))moved.push('leases');
 if((was.runner?.epoch??null)!==(is.runner?.epoch??null))moved.push('epoch');
 // `versions` has no marker of its own: it is the part of the global generation that no other family explains, so the film scan decides.
 const generationDelta=now.authority.generation-since.authority.generation;
 return {moved,generationDelta,generationMoved:generationDelta!==0,auxMoved:(since.aux?.generation??null)!==(now.aux?.generation??null)};
}

// ---- 2. Per-Film enumeration by keyset merge join against the ledger ------------------------------------------------------------------------------------------------
const FAMILY_PAGES={
 pointer:{sql:'SELECT film_id AS filmId, taste_profile_version AS tasteProfileVersion, taste_profile_hash AS tasteProfileHash, fingerprint_hash AS fingerprintHash, fingerprint_schema_version AS schemaVersion, prediction_prompt_version AS promptVersion, predicted_rating AS rating, r2_key AS r2Key, content_sha256 AS sha, updated_at AS updatedAt FROM prediction_pointer WHERE film_id > ? ORDER BY film_id LIMIT ?',params:(after,n)=>[after,n],key:row=>row.filmId},
 fingerprint:{sql:'SELECT film_id AS filmId, fingerprint_hash AS fingerprintHash, schema_version AS schemaVersion, prompt_version AS promptVersion, generated_at AS generatedAt, invalidated_at AS invalidatedAt, r2_key AS r2Key, content_sha256 AS sha FROM prediction_fingerprint WHERE film_id > ? ORDER BY film_id LIMIT ?',params:(after,n)=>[after,n],key:row=>row.filmId},
 // The key of a lineage row is (film_id, replaced_at); the cursor is the pair, joined with a tab, which sorts like the index.
 lineage:{sql:'SELECT film_id AS filmId, replaced_at AS replacedAt, predicted_rating AS rating, taste_profile_version AS tasteProfileVersion, fingerprint_hash AS fingerprintHash, r2_key AS r2Key, content_sha256 AS sha FROM prediction_lineage WHERE (film_id, replaced_at) > (?, ?) ORDER BY film_id, replaced_at LIMIT ?',params:(after,n)=>{const at=after.indexOf('\t'),film=at<0?after:after.slice(0,at),when=at<0?'':after.slice(at+1);return [film,when,n];},key:row=>row.filmId+'\t'+row.replacedAt},
};
export const SCANNED_FAMILIES=Object.freeze(Object.keys(FAMILY_PAGES));
export const PAGE_SQL=Object.freeze(Object.fromEntries(Object.entries(FAMILY_PAGES).map(([name,spec])=>[name,spec.sql])));
// Keys are compared as strings; film ids and ISO timestamps are ASCII, where the code unit order equals SQLite's BINARY order.
const filmOf=key=>{const at=key.indexOf('\t');return at<0?key:key.slice(0,at);};
const rowDigest=(family,row)=>{const {filmId,...rest}=row;return digestOf([family,filmId,rest]);};

// The ledger P8 provides: `range(family, after, upper, limit)` returns `{key, digest}` rows with `after < key <= upper` (upper null = no bound) in ascending key order, at most `limit`.
async function ledgerWindow(ledger,family,after,upper,limit,meter){
 const out=[];let from=after;
 for(;;){
  if(meter)meter.count('ledger_pages');
  const page=await ledger.range(family,from,upper,limit);
  if(!Array.isArray(page))throw failed('change_capture_ledger','range');
  out.push(...page);
  if(page.length<limit)return out;
  from=page[page.length-1].key;
 }
}

// One page of one family: the old rows after `after`, merged with the ledger rows of the same key window. Pure function of the two sources; calling it again with the same cursor returns the same changes.
export async function enumeratePage(db,{ledger,family,after='',pageSize=200,meter=null}){
 const spec=FAMILY_PAGES[family];
 if(!spec)throw failed('change_capture_family',family);
 if(!Number.isInteger(pageSize)||pageSize<1)throw failed('change_capture_page_size');
 const rows=await counted(meter).all(db,spec.sql,spec.params(after,pageSize));
 const full=rows.length===pageSize;
 const upper=full?spec.key(rows[rows.length-1]):null;
 const known=await ledgerWindow(ledger,family,after,upper,pageSize,meter);
 const byKey=new Map(known.map(item=>[item.key,item.digest]));
 const seen=new Set(),changes=[];
 for(const row of rows){
  const key=spec.key(row),digest=rowDigest(family,row);
  seen.add(key);
  const before=byKey.get(key)??null;
  if(before===null)changes.push({family,key,filmId:filmOf(key),kind:'added',before:null,after:digest});
  else if(before!==digest)changes.push({family,key,filmId:filmOf(key),kind:'changed',before,after:digest});
 }
 for(const item of known)if(!seen.has(item.key))changes.push({family,key:item.key,filmId:filmOf(item.key),kind:'removed',before:item.digest,after:null});
 changes.sort((x,y)=>x.key<y.key?-1:x.key>y.key?1:0);
 if(meter)meter.count('rows_compared',rows.length);
 return {changes,next:full?upper:null,done:!full,rows:rows.length};
}

// ---- 3. The catch-up from a token -----------------------------------------------------------------------------------------------------------------------------------
// `since`: the snapshot token (or the token of the previous pass). `ledger`: see ledgerWindow, plus `retries(): Map<filmId, digest>`-style access through `readRetries`.
// `readRetries()`: async, returns the stored retry or hold records `{filmId: record}`; the production wiring decodes the queue document ONCE (PredictionD1.openQueue(env)).
//    It is called only when the queue generation moved, or when `force` is set.
// `cursor`: `{family, after}` to resume; `maxPages`: stop after this many pages (an incomplete pass reports `complete:false` and a cursor, never `exact`).
// `closed`: set by P11 only, once the old writers are closed; it forces the scan even when the generation did not move and is the only way `exact` can be true.
// Exactness: a pass is exact only when it is complete, the old authority is closed by the caller, and the token read AFTER the scan equals the token read BEFORE it on every marker
// (nothing moved while the pages were read). An interim pass is informational (ADR 0245 decision 16, P9).
export async function catchUp(db,{since,ledger,readRetries=null,cursor=null,pageSize=200,maxPages=Infinity,closed=false,force=false,meter=null}){
 if(!since||since.version!==CHANGE_CAPTURE_VERSION)throw failed('change_capture_token','version');
 const start=await captureToken(db,{meter});
 const marker=compareTokens(since,start);
 const report={from:since.digest,to:null,generationDelta:marker.generationDelta,controlMoved:[...marker.moved],auxMoved:marker.auxMoved,
  filmChanges:[],retryChanges:[],scanned:false,skipped:null,complete:false,next:null,pages:0,exact:false,stableDuringScan:null,retryChecked:false,unexplainedChanges:false,fingerprintOccurrences:{lowerBound:0,namedGap:'G1'}};
 const scan=closed||force||marker.generationMoved||cursor!==null;
 if(!scan)report.skipped='generation_unchanged';
 let complete=!scan;
 if(scan){
  report.scanned=true;
  let at=cursor?SCANNED_FAMILIES.indexOf(cursor.family):0,after=cursor?cursor.after:'';
  if(at<0)throw failed('change_capture_cursor');
  complete=false;
  while(at<SCANNED_FAMILIES.length&&report.pages<maxPages){
   const family=SCANNED_FAMILIES[at];
   const page=await enumeratePage(db,{ledger,family,after,pageSize,meter});
   report.filmChanges.push(...page.changes);report.pages++;
   if(page.done){at++;after='';}else after=page.next;
  }
  complete=at>=SCANNED_FAMILIES.length;
  report.next=complete?null:{family:SCANNED_FAMILIES[at],after};
 }
 // Retry or hold: decoded once, and only when the queue generation says it can differ.
 if(typeof readRetries==='function'&&(marker.moved.includes('retry_or_hold')||closed||force)){
  const stored=await readRetries();
  if(meter)meter.count('queue_decodes');
  report.retryChanges=await retryChanges(ledger,stored,meter);
  report.retryChecked=true;
 }
 const end=await captureToken(db,{meter});
 report.to=end.digest;
 report.stableDuringScan=start.digest===end.digest;
 // Every changed row needs at least one guarded generation write; more changed Films than generation steps means a writer that does not bump the generation (an import or a direct statement).
 const changedFilms=new Set(report.filmChanges.map(change=>change.filmId));
 report.unexplainedChanges=changedFilms.size>end.authority.generation-since.authority.generation;
 const fingerprints=report.filmChanges.filter(change=>change.family==='fingerprint'&&change.kind!=='removed');
 report.fingerprintOccurrences.lowerBound=fingerprints.length;
 report.complete=complete;
 report.exact=Boolean(closed&&complete&&report.retryChecked&&report.stableDuringScan&&!report.unexplainedChanges);
 report.token=end;
 return report;
}

async function retryChanges(ledger,stored,meter){
 const records=Object.entries(stored||{}).map(([filmId,record])=>[filmId,digestOf(record)]).sort(([x],[y])=>x<y?-1:x>y?1:0);
 const known=await ledgerWindow(ledger,'retry','',null,500,meter);
 const byKey=new Map(known.map(item=>[item.key,item.digest]));
 const out=[],seen=new Set();
 for(const [filmId,digest] of records){
  const before=byKey.get(filmId)??null;
  if(before===null)out.push({family:'retry_or_hold',key:filmId,filmId,kind:'added',before:null,after:digest});
  else if(before!==digest)out.push({family:'retry_or_hold',key:filmId,filmId,kind:'changed',before,after:digest});
  seen.add(filmId);
 }
 for(const [filmId,digest] of byKey)if(!seen.has(filmId))out.push({family:'retry_or_hold',key:filmId,filmId,kind:'removed',before:digest,after:null});
 return out.sort((x,y)=>x.key<y.key?-1:x.key>y.key?1:0);
}

// ---- 4. Closure --------------------------------------------------------------------------------------------------------------------------------------------------------
// Read only. Tells P11 whether closing can begin and what is still in flight. It never takes a lease and never changes the stage.
//   - `liveLease`: a runner lease that has not expired: new starts are already refused while it is held, an in-flight run must be drained (completed or lease-expired) first.
//   - `stage`: staged held rows are evidence. They must be drained through their own settle path or preserved: the digest is recorded and re-verified at the fence (`stageDigest`).
export function closureReadiness(token,{now=Date.now()}={}){
 const runner=token.leases?.runner||null;
 const blockers=[];
 if(runner&&runner.expiresAt>now)blockers.push({code:'runner_lease_live',runId:runner.runId,epoch:runner.epoch,expiresAt:runner.expiresAt});
 if(runner&&runner.gateOpen)blockers.push({code:'submit_gate_open',runId:runner.runId,epoch:runner.epoch});
 if(token.stage.films.length>0)blockers.push({code:'stage_not_empty',films:[...token.stage.films],stageDigest:token.stage.digest,resolution:'drain_or_preserve'});
 if(token.recovery.active>0)blockers.push({code:'recovery_intents_active',active:token.recovery.active,resolution:'carried_by_catch_up'});
 // Only a live lease or an open gate stops the closure from beginning; staged rows and active intents are carried (preserved by digest or drained by their own settle path), never discarded.
 const hard=['runner_lease_live','submit_gate_open'];
 return {ready:!blockers.some(item=>hard.includes(item.code)),blockers,stageDigest:token.stage.digest};
}

// The compare-and-swap statements P11 puts at the FRONT of its flip batch (same `prediction_domain_cas` pattern as every old writer): each sets ok to a count that is 1 only if the marker still
// holds the value the final catch-up compared, and ok has CHECK (ok = 1), so a moved marker rolls the whole batch back. A write that landed after the final catch-up (an unguarded retry write,
// a queue rebuild, a recovery confirmation, a stale runner that read the new lease) therefore makes the flip refuse; the cure is another catch-up, never a partial flip.
export function finalFenceGuard(token){
 if(!token||token.version!==CHANGE_CAPTURE_VERSION)throw failed('change_capture_token','version');
 const cas=(predicate,params)=>['UPDATE prediction_domain_cas SET ok=(SELECT '+predicate+') WHERE id=1',params];
 const a=token.authority,statements=[
  cas("COUNT(*) FROM prediction_domain_authority WHERE id=1 AND mode='d1' AND generation=? AND queue_generation=? AND profile_generation=?",[a.generation,a.queueGeneration,a.profileGeneration]),
  cas('COUNT(*) FROM prediction_recovery_revision WHERE id=1 AND revision=?',[token.recovery.revision]),
  cas('COUNT(*) FROM prediction_batch_stage_head WHERE id=1 AND revision=?',[token.stage.revision]),
 ];
 if(token.aux)statements.push(cas('COUNT(*) FROM prediction_aux_authority WHERE id=1 AND generation=?',[token.aux.generation]));
 for(const name of ['runner','writer']){
  const lease=token.leases?.[name];
  statements.push(lease?cas('COUNT(*) FROM prediction_lease WHERE name=? AND token=?',[name,lease.token]):cas('COUNT(*)=0 FROM prediction_lease WHERE name=?',[name]));
 }
 statements.push(cas('COUNT(*)=? AND COALESCE(MAX(created_at),\'\')=? FROM prediction_run_manifest',[token.manifests.count,token.manifests.latestAt??'']));
 return statements;
}

// A phase trace is valid when it names every phase of the closure exactly in the order of ADR 0245's cutover protocol; `bump_lease_epoch`, `close_commit_gate` and `close_old_writers`
// may interleave among themselves. Pure; P11's runbook step list is checked against it.
export function validateClosureOrder(trace){
 const rank=new Map(CLOSURE_PHASES.map((name,at)=>[name,at]));
 const group=name=>['bump_lease_epoch','close_commit_gate','close_old_writers'].includes(name)?2.5:rank.get(name);
 const problems=[];
 for(const name of trace)if(!rank.has(name))problems.push('unknown phase '+name);
 for(const name of CLOSURE_PHASES)if(!trace.includes(name))problems.push('missing phase '+name);
 for(let at=1;at<trace.length;at++){const a=group(trace[at-1]),b=group(trace[at]);if(a!==undefined&&b!==undefined&&b<a)problems.push(trace[at]+' before '+trace[at-1]);}
 return {ok:problems.length===0,problems};
}
