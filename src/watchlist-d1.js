// ADR 0186 (Accepted), AIR-569. The Watchlist as its own D1 authority (schema v31, migrations/0031_watchlist_authority.sql). DORMANT: nothing activates it. The Worker reads it only while the
// marker is `d1`; with the tables absent (schema below 31) or the marker `epg` the published EPG generation serves the membership exactly as before. This module is storage only: it never reads or
// writes R2, never fetches Letterboxd, never decides a Workflow slot and never builds an Event (AIR-570 owns those). The Worker bundle wraps it as `WatchlistD1`; tests load it as an ES module.
//
// Authority (one marker row, watchlist_authority, independent of every other domain):
//  - `legacy` (the EPG generation serves) only when the database proves it is pre-migration: the tables are absent AND schema_contract answers a version below 31. A missing binding, an unreadable
//    schema_contract or version 31 without the tables is `closed`. The one exception is the explicit local stand-in `WATCHLIST_DB_OPTIONAL=standin`, never set in production.
//  - mode epg -> `epg`: the EPG generation serves (writes `held` is the import fence); mode d1 -> `d1`: the snapshot serves and R2 is never read as authority.
//  - any other state with the tables present, or a storage error -> `closed`. Never the EPG generation as a fallback for a `d1` read.
//
// A snapshot is published by stage-verify-switch (ADR 0186 decision 1): the attempt stages its own ordered rows under its own snapshot_id (no version named), reads them back, then ONE batch
// asserts the authority, the optional caller guards (the Workflow's mode epoch, AIR-570), a compare-and-swap of the pointer on (version, revision), re-asserts the staged shape, and inserts the snapshot,
// the change rows, the causal effect rows and the admission ledger rows. A loser of the CAS writes nothing but garbage under its own snapshot_id. An unknown outcome is classified BY snapshot_id.

const FENCE='UPDATE watchlist_cas SET ok=changes() WHERE id=1';
// AIR-599: the first-seen snapshots of the ledger rows that are still open (retention keeps their headers).
const LEDGER_REFS="SELECT first_seen_snapshot_id FROM watchlist_admission_pending WHERE state IN ('pending','terminal')";
const TABLES=['watchlist_authority','watchlist_cas','watchlist_current','watchlist_staging','watchlist_snapshot','watchlist_member','watchlist_change','watchlist_effect','watchlist_admission_pending'];
export const SCHEMA_VERSION=31;
// AIR-905 / ADR 0246 G5 (S5a AIR-826 Done): new promotions no longer enqueue `scan_facts`.
// Leftover pending rows still drain first (`RETIRED_EFFECTS` stay in ALL_EFFECTS and in the order CASE).
export const RETIRED_EFFECTS=['scan_facts'];
export const EFFECTS=['retention','removal_enqueue'];
// ADR 0203 (AIR-582): the fourth, OPTIONAL causal effect. It exists only for a snapshot promoted while the membership marker (schema 37) says `sync`; below that state every promotion has exactly the live effects above.
export const MEMBERSHIP_EFFECT='membership';
export const ALL_EFFECTS=[...RETIRED_EFFECTS,...EFFECTS,MEMBERSHIP_EFFECT];
// ADR 0232: one retention row per captured promotion. It is not an ordinary effect. A proven schema below 58, or mode off, writes nothing.
export const HANDOFF_EFFECT='discovery_handoff';
const ORDINARY_PENDING="status='pending' AND effect<>'"+HANDOFF_EFFECT+"'";
export const LIMITS={inChunk:90,stageBatch:50,maxFilms:5000,keepSnapshots:8,stagingGuardMs:30*60000,gcBatch:200,pendingCap:500,staleMs:24*3600000,textChars:500,pruneBatch:200};
// ADR 0264: reopen leave-superseded rows without filling the pending cap so a later Watchlist add can still promote (`admission_ledger_full`).
export const LEAVE_SUPERSEDED_RESERVE=50;
// The marker read also proves the singleton fence row exists: without it the domain is closed.
// Sibling tables are referenced as bound LIMIT 1 probes so a partial install (a missing
// watchlist_effect, for example) still throws `no such table` and inventories. The probes
// never scan sqlite_master and never COUNT a membership table.
const MARKER_SQL='SELECT mode, generation, writes, '+TABLES.filter(name=>name!=='watchlist_authority').map(name=>name==='watchlist_cas'?"(SELECT COUNT(*) FROM watchlist_cas WHERE id=1) AS cas":'(SELECT 1 FROM '+name+' LIMIT 1)').join(', ')+' FROM watchlist_authority WHERE id=1';
const CURRENT_SQL='SELECT version, snapshot_id, list_sha256, film_count, last_success_at, last_success_run, last_success_slot, last_attempt_at, last_attempt_outcome, effects_drained_version, mirror_delivered_snapshot_id, mirror_attempts, mirror_next_retry_at, revision FROM watchlist_current WHERE id=1';
const INVENTORY_SQL="SELECT name FROM sqlite_master WHERE type='table' AND name IN ("+TABLES.map(name=>"'"+name+"'").join(',')+')';
const NO_SUCH_TABLE=/no such table/i;
// Every guard of a batch is an upsert of the fence row, never an UPDATE of it: an UPDATE that matches no row passes silently, while the upsert evaluates `CHECK (ok = 1)` on both paths.
const GUARD=expression=>'INSERT INTO watchlist_cas (id, ok) SELECT 1, '+expression+' WHERE 1 ON CONFLICT(id) DO UPDATE SET ok=excluded.ok';
const AUTHORITY_GUARD=[GUARD("(SELECT COUNT(*) FROM watchlist_authority WHERE id=1 AND mode='d1' AND writes='open' AND generation=?)"),null];

function database(source){return source&&typeof source.prepare==='function'?source:source?.DB;}
export function bindingOf(source){const db=database(source);return db&&typeof db.prepare==='function'?db:null;}
// AIR-968: the same operation-scoped gateReuse facts as FilmPersonAuthority. This module is bundled without imports, so it reads the existing scope object on env and keeps nothing else.
function peekSchemaFact(source,key){
 const scope=source?.gateReuse;
 if(!scope||!(scope.facts instanceof Map)||typeof scope.now!=='function')return undefined;
 const hit=scope.facts.get(key);
 if(hit&&scope.now()-hit.at<scope.ttlMs){if(scope.stats)scope.stats.factHits++;return hit.value;}
 if(scope.stats)scope.stats.factMisses++;
 return undefined;
}
function rememberSchemaFact(source,key,value){
 const scope=source?.gateReuse;
 if(scope&&scope.facts instanceof Map&&typeof scope.now==='function')scope.facts.set(key,{value,at:scope.now()});
}
async function one(db,sql,params=[]){return (await db.prepare(sql).bind(...params).first())??null;}
async function many(db,sql,params=[]){return (await db.prepare(sql).bind(...params).all()).results||[];}
async function sha256(text){return [...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text)))].map(byte=>byte.toString(16).padStart(2,'0')).join('');}
const iso=ms=>new Date(ms).toISOString();

// -> {state:'legacy'} | {state:'epg'|'d1',writes,generation} | {state:'closed',reason:'unavailable'|'contradiction'}
//    `unavailable` is a storage error (a retryable D1 fault); `contradiction` is a state that cannot be served (structural, never retried into another source).
export async function readAuthority(source){
 const db=database(source);
 const standin=source?.WATCHLIST_DB_OPTIONAL==='standin';
 if(!db||typeof db.prepare!=='function')return standin?{state:'legacy'}:{state:'closed',reason:'contradiction'};
 // AIR-903. Finds `pinWatchlistForFinds` / `watchlistStill` pin through this function. sqlite_master IN of the
 // nine Watchlist tables scans the whole catalogue (~1000 rows_read) on every GET and is the live wrap of a D1
 // 10s-window overload as watchlist_unavailable after the published-EPG pin was bound. The installed production
 // marker is one bound SELECT (authority PK, cas COUNT, LIMIT 1 on each sibling). A missing sibling table
 // throws `no such table` and inventories so partial-install stays contradiction. GET writes nothing.
 try{
  const row=await one(db,MARKER_SQL);
  if(!row||Number(row.cas)!==1||(row.mode!=='epg'&&row.mode!=='d1')||(row.writes!=='open'&&row.writes!=='held')||!Number.isInteger(Number(row.generation)))return {state:'closed',reason:'contradiction'};
  return {state:row.mode,writes:row.writes,generation:Number(row.generation)};
 }catch(error){
  if(!NO_SUCH_TABLE.test(String(error?.message||error?.cause?.message||error)))return {state:'closed',reason:'unavailable'};
 }
 let names;
 try{names=(await many(db,INVENTORY_SQL)).map(row=>row.name);}
 catch{return {state:'closed',reason:'unavailable'};}
 if(!names.length){
  let version=null;
  try{version=Number((await one(db,'SELECT version FROM schema_contract WHERE id=1'))?.version);}catch{return standin?{state:'legacy'}:{state:'closed',reason:'unavailable'};}
  return Number.isFinite(version)&&version<SCHEMA_VERSION?{state:'legacy'}:(standin?{state:'legacy'}:{state:'closed',reason:'contradiction'});
 }
 if(TABLES.some(name=>!names.includes(name)))return {state:'closed',reason:'contradiction'};
 let row;
 try{row=await one(db,MARKER_SQL);}catch{return {state:'closed',reason:'unavailable'};}
 if(!row||Number(row.cas)!==1||(row.mode!=='epg'&&row.mode!=='d1')||(row.writes!=='open'&&row.writes!=='held')||!Number.isInteger(Number(row.generation)))return {state:'closed',reason:'contradiction'};
 return {state:row.mode,writes:row.writes,generation:Number(row.generation)};
}

// ---- the list ------------------------------------------------------------------------------------------------------------
// A scan result film: {id (the Letterboxd id), title, year, url}. The Worker's parsed list uses `id`; the table uses `lid`. -> normalized films or null
export function normalizeFilms(list){
 if(!Array.isArray(list)||list.length>LIMITS.maxFilms)return null;
 const out=[],seen=new Set();
 for(let ordinal=0;ordinal<list.length;ordinal++){
  const film=list[ordinal];
  if(!film||typeof film!=='object')return null;
  const lid=film.lid??film.id;
  if(typeof lid!=='string'||!lid||lid.length>100||seen.has(lid))return null;
  seen.add(lid);
  const title=film.title==null?'':film.title,url=film.url;
  if(typeof title!=='string'||title.length>LIMITS.textChars||typeof url!=='string'||!url||url.length>LIMITS.textChars)return null;
  const year=film.year==null?null:film.year;
  if(year!==null&&!(Number.isInteger(year)&&year>=1800&&year<=2200))return null;
  out.push({ordinal,lid,title,year,url});
 }
 return out;
}
// The digest of an ORDERED list. Equality of lengths is never equality of the list: a 1-for-1 replacement changes it.
export async function listDigest(films){return sha256(films.map(film=>film.ordinal+'\t'+film.lid+'\t'+film.title+'\t'+(film.year??'')+'\t'+film.url+'\n').join(''));}
export function toEpgFilm(film){return {id:film.lid,title:film.title,...(film.year==null?{}:{year:film.year}),url:film.url};}

function membersOk(rows,count){
 if(rows.length!==count)return false;
 const ids=new Set();
 for(let index=0;index<rows.length;index++){
  if(Number(rows[index].ordinal)!==index||typeof rows[index].lid!=='string'||!rows[index].lid||ids.has(rows[index].lid))return false;
  ids.add(rows[index].lid);
 }
 return true;
}
const filmOf=row=>({ordinal:Number(row.ordinal),lid:row.lid,title:row.title,year:row.year==null?null:Number(row.year),url:row.url});
const currentOf=row=>({version:Number(row.version),snapshotId:row.snapshot_id??null,listSha256:row.list_sha256??null,filmCount:row.film_count==null?null:Number(row.film_count),lastSuccessAt:row.last_success_at??null,lastSuccessRun:row.last_success_run??null,lastSuccessSlot:row.last_success_slot??null,lastAttemptAt:row.last_attempt_at??null,lastAttemptOutcome:row.last_attempt_outcome??null,effectsDrainedVersion:Number(row.effects_drained_version),mirrorDeliveredSnapshotId:row.mirror_delivered_snapshot_id??null,mirrorAttempts:Number(row.mirror_attempts),mirrorNextRetryAt:row.mirror_next_retry_at??null,revision:Number(row.revision)});

// The age warning of ADR 0186 decision 6: no hard TTL, a warning above 24 hours.
export function staleness(lastSuccessAt,now=Date.now()){
 const at=Date.parse(lastSuccessAt||'');
 if(!Number.isFinite(at))return {stale:true,ageMs:null};
 const age=Math.max(0,now-at);
 return {stale:age>LIMITS.staleMs,ageMs:age};
}

// The current snapshot, assembled and verified, in ONE read batch (marker, pointer, snapshot row, members), so they are one view.
// -> {ok:true,snapshot} | {ok:false,reason:'closed'|'held'|'moved'|'absent'|'malformed'|'unavailable'}
//    snapshot = {version,snapshotId,observedAt,committedAt,lastSuccessAt,listSha256,filmCount,films:[{ordinal,lid,title,year,url}],stale,ageMs,current}
// `closed`: the marker is not `d1` (this reader never answers for another mode). `held`: writes are held (an import fence): refused, never served. `moved`: `generation` was given and the marker
// carries another one (the authority changed between the caller's check and this read). `absent`: version 0, nothing was ever promoted or imported.
export async function readCurrent(source,{now=Date.now(),generation=null}={}){
 const db=database(source);
 if(!db||typeof db.batch!=='function')return {ok:false,reason:'unavailable'};
 let parts;
 try{
  parts=await db.batch([
   MARKER_SQL,CURRENT_SQL,
   'SELECT snapshot_id, version, scan_id, observed_at, committed_at, film_count, list_sha256, prev_version, slot_key, run_id FROM watchlist_snapshot WHERE snapshot_id=(SELECT snapshot_id FROM watchlist_current WHERE id=1)',
   'SELECT ordinal, lid, title, year, url FROM watchlist_member WHERE snapshot_id=(SELECT snapshot_id FROM watchlist_current WHERE id=1) ORDER BY ordinal',
  ].map(sql=>db.prepare(sql).bind()));
 }catch{return {ok:false,reason:'unavailable'};}
 const [marker,current,snapshot,members]=parts.map(part=>part.results||[]);
 if(!marker[0]||marker[0].mode!=='d1'||Number(marker[0].cas)!==1)return {ok:false,reason:'closed'};
 if(marker[0].writes!=='open')return {ok:false,reason:'held'};
 if(generation!==null&&Number(marker[0].generation)!==generation)return {ok:false,reason:'moved'};
 if(!current[0])return {ok:false,reason:'malformed'};
 const pointer=currentOf(current[0]);
 if(pointer.version===0||!pointer.snapshotId)return {ok:false,reason:'absent'};
 try{
  const row=snapshot[0];
  // The bootstrap import (version 1) is a snapshot too: it has a row in watchlist_snapshot with its own digest.
  if(!row||Number(row.version)!==pointer.version||row.list_sha256!==pointer.listSha256||Number(row.film_count)!==pointer.filmCount)return {ok:false,reason:'malformed'};
  if(!membersOk(members,pointer.filmCount))return {ok:false,reason:'malformed'};
  const films=members.map(filmOf);
  if(await listDigest(films)!==pointer.listSha256)return {ok:false,reason:'malformed'};
  const age=staleness(pointer.lastSuccessAt,now);
  return {ok:true,snapshot:{version:pointer.version,snapshotId:pointer.snapshotId,observedAt:row.observed_at,committedAt:row.committed_at,lastSuccessAt:pointer.lastSuccessAt,listSha256:pointer.listSha256,filmCount:pointer.filmCount,films,stale:age.stale,ageMs:age.ageMs,current:pointer,authority:{generation:Number(marker[0].generation),writes:'open'}}};
 }catch{return {ok:false,reason:'malformed'};}
}

// The one read of the EPG run start (ADR 0186 decision 6): the ordered list to copy into the run and the three pin fields. It never waits, never calls Letterboxd and has no TTL.
// Fail-closed only when no snapshot exists or it is unreadable (a D1 fault, not a Letterboxd one). -> {ok:true,films,pin,warning} | {ok:false,reason}
export async function pinForEpg(source,{now=Date.now(),generation=null}={}){
 const out=await readCurrent(source,{now,generation});
 if(!out.ok)return {ok:false,reason:out.reason==='absent'?'watchlist_snapshot_absent':out.reason==='held'?'watchlist_writes_held':out.reason==='moved'?'watchlist_authority_moved':'watchlist_unavailable'};
 const s=out.snapshot;
 return {ok:true,films:s.films.map(toEpgFilm),pin:{watchlistVersion:s.version,watchlistSnapshotId:s.snapshotId,watchlistLastSuccessAt:s.lastSuccessAt,watchlistObservedAt:s.observedAt,watchlistListSha256:s.listSha256},warning:s.stale?'watchlist_stale':null,ageMs:s.ageMs};
}

// The added and removed ids of one promoted snapshot, from the durable change rows. -> {ok:true,added:[{lid,ordinal}],removed:[{lid,prevOrdinal}]} | {ok:false,reason}
export async function readChanges(source,snapshotId){
 const db=database(source);
 if(!db)return {ok:false,reason:'unavailable'};
 let rows;
 try{rows=await many(db,'SELECT kind, lid, ordinal, prev_ordinal FROM watchlist_change WHERE snapshot_id=? ORDER BY kind, COALESCE(ordinal, prev_ordinal)',[snapshotId]);}catch{return {ok:false,reason:'unavailable'};}
 return {ok:true,added:rows.filter(row=>row.kind==='added').map(row=>({lid:row.lid,ordinal:Number(row.ordinal)})),removed:rows.filter(row=>row.kind==='removed').map(row=>({lid:row.lid,prevOrdinal:Number(row.prev_ordinal)}))};
}

// The ordered members and header of ONE promoted snapshot (not only the current one): the causal effects of an older version are applied after a newer one was promoted, so they need their own list.
// Read only. -> {ok:true,snapshot:{snapshotId,version,scanId,observedAt,committedAt,slotKey,runId,films}} | {ok:false,reason:'absent'|'malformed'|'unavailable'}
export async function readSnapshot(source,snapshotId){
 const db=database(source);
 if(!db||typeof snapshotId!=='string'||!snapshotId)return {ok:false,reason:'unavailable'};
 let head,rows;
 try{
  head=await one(db,'SELECT snapshot_id, version, scan_id, observed_at, committed_at, film_count, list_sha256, prev_version, slot_key, run_id FROM watchlist_snapshot WHERE snapshot_id=?',[snapshotId]);
  if(!head)return {ok:false,reason:'absent'};
  rows=await many(db,'SELECT ordinal, lid, title, year, url FROM watchlist_member WHERE snapshot_id=? ORDER BY ordinal',[snapshotId]);
 }catch{return {ok:false,reason:'unavailable'};}
 if(!membersOk(rows,Number(head.film_count)))return {ok:false,reason:'malformed'};
 const films=rows.map(filmOf);
 if(await listDigest(films)!==head.list_sha256)return {ok:false,reason:'malformed'};
 return {ok:true,snapshot:{snapshotId:head.snapshot_id,version:Number(head.version),scanId:head.scan_id,observedAt:head.observed_at,committedAt:head.committed_at,prevVersion:Number(head.prev_version),slotKey:head.slot_key,runId:head.run_id,films}};
}
// The id of the promoted snapshot of one version (the predecessor named by `prevVersion`). -> {ok:true,snapshotId} | {ok:false,reason:'absent'|'unavailable'}
export async function snapshotIdOfVersion(source,version){
 const db=database(source);
 if(!db||!Number.isInteger(version)||version<1)return {ok:false,reason:'absent'};
 try{const row=await one(db,'SELECT snapshot_id FROM watchlist_snapshot WHERE version=?',[version]);return row?{ok:true,snapshotId:row.snapshot_id}:{ok:false,reason:'absent'};}catch{return {ok:false,reason:'unavailable'};}
}

// ---- the fenced batch ----------------------------------------------------------------------------------------------------
// `extra` = the caller's own guards, [sql, params] pairs that INSERT into watchlist_cas through GUARD (the Workflow mode epoch of AIR-570). Statements with more than 100 binds are refused.
async function fenced(db,statements){
 if(typeof db.batch!=='function')return 'unavailable';
 if(statements.some(([,params])=>params.length>100))return 'unavailable';
 try{await db.batch(statements.map(([sql,params])=>db.prepare(sql).bind(...params)));return 'ok';}
 catch(error){
  const message=String(error?.message||error);
  if(/CHECK constraint failed|UNIQUE constraint failed|FOREIGN KEY|watchlist_current_regress|watchlist_listing_sealed_uncovered|watchlist_listing_capability_regress|PRIMARY KEY/i.test(message))return 'conflict';
  return 'unavailable';
 }
}
export const guardOf=GUARD;
const authorityGuard=generation=>[AUTHORITY_GUARD[0],[generation]];
function callerGuards(ctx){
 if(ctx?.guards===undefined||ctx.guards===null)return [];
 const extra=ctx.guards;
 if(!Array.isArray(extra))return null;
 return extra.every(item=>Array.isArray(item)&&typeof item[0]==='string'&&Array.isArray(item[1]))?extra:null;
}

// What an unknown publish was, from the snapshot id and never from the pointer alone (ADR 0186 decision 1, T13).
// -> 'applied' | 'not_applied' | 'superseded' | 'indeterminate'
export async function classifyPublish(source,{snapshotId,expectedVersion}){
 const db=database(source);
 if(!db||typeof snapshotId!=='string'||!Number.isInteger(expectedVersion)||expectedVersion<0)return 'indeterminate';
 try{
  const promoted=await one(db,'SELECT version FROM watchlist_snapshot WHERE snapshot_id=?',[snapshotId]);
  if(promoted)return 'applied';
  const row=await one(db,'SELECT version, snapshot_id FROM watchlist_current WHERE id=1');
  if(!row)return 'indeterminate';
  if(Number(row.version)===expectedVersion)return 'not_applied';
  if(Number(row.version)>expectedVersion&&row.snapshot_id&&row.snapshot_id!==snapshotId)return 'superseded';
  return 'indeterminate';
 }catch{return 'indeterminate';}
}

// Removes at most `gcBatch` member rows (and then the staging rows) of abandoned attempts per call: attempts that are neither the current pointer, nor a promoted snapshot, nor newer than the
// 30-minute guard. Each pass is fenced. -> {ok:true,removed} | {ok:false,reason}
export async function cleanupAbandoned(source,ctx={}){
 const db=database(source);
 if(!db)return {ok:false,reason:'unavailable'};
 const gate=await readAuthority(db);
 if(gate.state!=='d1')return {ok:false,reason:'closed'};
 if(gate.writes!=='open')return {ok:false,reason:'writes_held'};
 const extra=callerGuards(ctx);
 if(!extra)return {ok:false,reason:'shape'};
 const cutoff=iso((ctx.now??Date.now())-LIMITS.stagingGuardMs);
 const abandoned="snapshot_id IN (SELECT snapshot_id FROM watchlist_staging WHERE started_at<? AND snapshot_id NOT IN (SELECT snapshot_id FROM watchlist_snapshot) AND snapshot_id IS NOT (SELECT snapshot_id FROM watchlist_current WHERE id=1))";
 let removed=0;
 for(let pass=0;pass<5;pass++){
  let before;
  try{before=Number((await one(db,'SELECT COUNT(*) AS n FROM watchlist_member WHERE '+abandoned,[cutoff]))?.n);}catch{return {ok:false,reason:'unavailable'};}
  if(!before)break;
  const outcome=await fenced(db,[authorityGuard(gate.generation),...extra,['DELETE FROM watchlist_member WHERE rowid IN (SELECT rowid FROM watchlist_member WHERE '+abandoned+' LIMIT ?)',[cutoff,LIMITS.gcBatch]]]);
  if(outcome!=='ok')return {ok:false,reason:outcome==='conflict'?'conflict':'unavailable'};
  removed+=Math.min(before,LIMITS.gcBatch);
 }
 // Staging rows with no member left (and no promotion) go with their members.
 const outcome=await fenced(db,[authorityGuard(gate.generation),...extra,['DELETE FROM watchlist_staging WHERE started_at<? AND snapshot_id NOT IN (SELECT snapshot_id FROM watchlist_snapshot) AND snapshot_id IS NOT (SELECT snapshot_id FROM watchlist_current WHERE id=1) AND snapshot_id NOT IN (SELECT snapshot_id FROM watchlist_member)',[cutoff]]]);
 if(outcome!=='ok')return {ok:false,reason:outcome==='conflict'?'conflict':'unavailable'};
 return {ok:true,removed};
}

// A failed or incomplete scan updates only the attempt columns, ordered by attempt time, never the success columns (ADR 0186 decision 1). Guarded by the authority only.
// -> {ok:true} | {ok:false,reason}
export async function recordAttempt(source,{at,outcome,now,guards}){
 const db=database(source);
 if(!db)return {ok:false,reason:'unavailable'};
 if(typeof at!=='string'||!Number.isFinite(Date.parse(at))||typeof outcome!=='string'||!outcome||outcome.length>60)return {ok:false,reason:'shape'};
 const gate=await readAuthority(db);
 if(gate.state!=='d1')return {ok:false,reason:'closed'};
 if(gate.writes!=='open')return {ok:false,reason:'writes_held'};
 const extra=callerGuards({guards});
 if(!extra)return {ok:false,reason:'shape'};
 const result=await fenced(db,[authorityGuard(gate.generation),...extra,
  ['UPDATE watchlist_current SET last_attempt_at=?, last_attempt_outcome=?, revision=revision+1, updated_at=? WHERE id=1 AND (last_attempt_at IS NULL OR last_attempt_at<=?)',[at,outcome,iso(now??Date.now()),at]]]);
 if(result==='conflict')return {ok:false,reason:'conflict'};
 return result==='ok'?{ok:true}:{ok:false,reason:'unavailable'};
}

// ---- mirror delivery bookkeeping (AIR-571 M1, ADR 0186 decision 1a) --------------------------------------------------------------
// `mirror_delivered_snapshot_id` holds the DELIVERY TOKEN `<snapshot_id>|<last_success_at>` of the last root `watchlist.json` the mirror reconcile proved stored: a no_change scan moves `last_success_at` without a new
// snapshot id, and the root carries that freshness, so the token is what is owed, not the snapshot id alone. The debt is always ONE target, the current pointer. These writes raise `revision` by one like every write of the pointer (the table's trigger requires it); they happen only while the target is still owed, so a repeated acknowledgement changes nothing. A scan whose pointer compare-and-swap loses to one is replayed by the
// repository adapter only when the pointer proves bookkeeping-only contention (see pointerPin). They carry the authority guard, so they only land while the marker is `d1`/`open` at the generation the reconcile read.
export const mirrorToken=(snapshotId,lastSuccessAt)=>String(snapshotId)+'|'+String(lastSuccessAt);
// outcome 'delivered' (proved stored) | 'failed' (attempts+1 and the next retry time, compare-and-swap on the attempts read). -> {ok:true} | {ok:false,reason:'closed'|'writes_held'|'moved'|'conflict'|'shape'|'unavailable'}
export async function recordMirror(source,{outcome,snapshotId,lastSuccessAt,generation,attempts=0,nextRetryAt=null,now,guards}){
 const db=database(source);
 if(!db)return {ok:false,reason:'unavailable'};
 if(!['delivered','failed'].includes(outcome)||typeof snapshotId!=='string'||!snapshotId||typeof lastSuccessAt!=='string'||!Number.isInteger(generation)||!Number.isInteger(attempts)||attempts<0)return {ok:false,reason:'shape'};
 if(outcome==='failed'&&!(typeof nextRetryAt==='string'&&Number.isFinite(Date.parse(nextRetryAt))))return {ok:false,reason:'shape'};
 const extra=callerGuards({guards});
 if(!extra)return {ok:false,reason:'shape'};
 const gate=await readAuthority(db);
 if(gate.state!=='d1')return {ok:false,reason:'closed'};
 if(gate.writes!=='open')return {ok:false,reason:'writes_held'};
 if(gate.generation!==generation)return {ok:false,reason:'moved'};
 const at=iso(now??Date.now());
 const token=mirrorToken(snapshotId,lastSuccessAt);
 // Diagnostics: an already delivered target is reported as such (`applied:false`), never as a newly recorded attempt or acknowledgement. The batch below still re-asserts everything.
 let seen=null;
 try{seen=await one(db,'SELECT snapshot_id, last_success_at, mirror_delivered_snapshot_id FROM watchlist_current WHERE id=1');}catch{return {ok:false,reason:'unavailable'};}
 if(seen&&seen.snapshot_id===snapshotId&&seen.last_success_at===lastSuccessAt&&seen.mirror_delivered_snapshot_id===token)return {ok:true,applied:false,reason:'already_delivered'};
 // The target must still be the CURRENT pointer (a guard, so a stale pass records nothing), and the bookkeeping applies only while the target is still OWED: an already delivered target is an idempotent no-op
 // (no row change, so no revision bump and no contention with a scan), and a late failure never records debt after a successful acknowledgement of the same target.
 const targetGuard=[GUARD('(SELECT COUNT(*) FROM watchlist_current WHERE id=1 AND snapshot_id=? AND last_success_at=?)'),[snapshotId,lastSuccessAt]];
 const update=outcome==='delivered'
  ?['UPDATE watchlist_current SET mirror_delivered_snapshot_id=?, mirror_attempts=0, mirror_next_retry_at=NULL, revision=revision+1, updated_at=? WHERE id=1 AND snapshot_id=? AND last_success_at=? AND mirror_delivered_snapshot_id IS NOT ?',[token,at,snapshotId,lastSuccessAt,token]]
  :['UPDATE watchlist_current SET mirror_attempts=mirror_attempts+1, mirror_next_retry_at=?, revision=revision+1, updated_at=? WHERE id=1 AND snapshot_id=? AND last_success_at=? AND mirror_attempts=? AND mirror_delivered_snapshot_id IS NOT ?',[nextRetryAt,at,snapshotId,lastSuccessAt,attempts,token]];
 // `applied` comes from the ACTUAL result of the conditional UPDATE: a trailing `SELECT changes()` in the same batch answers with the affected rows of that very statement. The early read above proves nothing about
 // the batch (another pass may have acknowledged, or won the attempts compare-and-swap, in between): a batch that succeeded but changed no row is a proven no-op (`applied:false`), and a result that cannot be read
 // is unproven (`applied:null`), never reported as recorded.
 const statements=[authorityGuard(generation),...extra,targetGuard,update,['SELECT changes() AS changed',[]]];
 if(statements.some(([,params])=>params.length>100))return {ok:false,reason:'unavailable'};
 let results;
 try{results=await db.batch(statements.map(([sql,params])=>db.prepare(sql).bind(...params)));}
 catch(error){
  const message=String(error?.message||error);
  if(/CHECK constraint failed|UNIQUE constraint failed|FOREIGN KEY|watchlist_current_regress|PRIMARY KEY/i.test(message))return {ok:false,reason:'conflict'};
  return {ok:false,reason:'unavailable'};
 }
 // Only an explicit numeric 0 or 1 is a result: null, a string or anything else is unproven (never coerced to 0).
 const changed=results?.[results.length-1]?.results?.[0]?.changed;
 if(typeof changed!=='number'||(changed!==0&&changed!==1))return {ok:true,applied:null,reason:'result_unreadable'};
 return changed>0?{ok:true,applied:true}:{ok:true,applied:false,reason:'not_owed'};
}

// Footer and read-model freshness. One read of the marker, the CAS row and the snapshot pointer. `epg` and `legacy` are the only authorities that may use the EPG clock. A held marker, a missing or unmatched snapshot, an unreadable store and a contradictory marker are explicit. The attempt reason is taken only from the watchlist slot event whose time matches this attempt. Read only.
const FRESH_COLUMNS="c.version AS version, c.snapshot_id AS snapshot_id, c.list_sha256 AS list_sha256, c.film_count AS film_count, c.last_success_at AS last_success_at, c.last_attempt_at AS last_attempt_at, c.last_attempt_outcome AS last_attempt_outcome, a.mode AS mode, a.writes AS writes, a.generation AS generation, (SELECT COUNT(*) FROM watchlist_cas WHERE id=1) AS cas, s.version AS snap_version, s.list_sha256 AS snap_sha, s.film_count AS snap_count";
const FRESH_FROM=" FROM watchlist_current c JOIN watchlist_authority a ON a.id=1 LEFT JOIN watchlist_snapshot s ON s.snapshot_id=c.snapshot_id WHERE c.id=1";
const FRESH_SQL="SELECT "+FRESH_COLUMNS+", (SELECT e.payload_json FROM letterboxd_slot_event e WHERE e.type='watchlist' AND e.at=c.last_attempt_at LIMIT 1) AS attempt_event"+FRESH_FROM;
const FRESH_POINTER="SELECT "+FRESH_COLUMNS+FRESH_FROM;
const ATTEMPT_REASONS=['upstream_cooldown','http_429','http_403','challenge','http_5xx','network_error','incomplete'];
function freshnessOfRow(row){
 if(!row||Number(row.cas)!==1||!Number.isInteger(Number(row.generation))||(row.writes!=='open'&&row.writes!=='held'))return {authority:'contradictory'};
 if(row.mode==='epg')return {authority:'epg'};
 if(row.mode!=='d1')return {authority:'contradictory'};
 if(row.writes!=='open')return {authority:'held'};
 if(!row.snapshot_id||Number(row.version)<1||row.snap_version==null)return {authority:'absent'};
 if(Number(row.snap_version)!==Number(row.version)||row.snap_sha!==row.list_sha256||Number(row.snap_count)!==Number(row.film_count))return {authority:'malformed'};
 let reason=null;
 if(row.attempt_event){
  try{const payload=JSON.parse(row.attempt_event);if(payload?.outcome===row.last_attempt_outcome&&ATTEMPT_REASONS.includes(payload?.reason))reason=payload.reason;}catch{reason=null;}
 }
 return {authority:'d1',lastSuccessAt:row.last_success_at??null,lastAttemptAt:row.last_attempt_at??null,lastAttemptOutcome:row.last_attempt_outcome??null,lastAttemptReason:reason};
}
export async function membershipFreshness(source){
 const db=database(source);
 if(!db||typeof db.prepare!=='function'){const auth=await readAuthority(source);return auth.state==='legacy'?{authority:'legacy'}:{authority:auth.reason==='unavailable'?'unreadable':'contradictory'};}
 const pointer=async()=>{
  const row=await one(db,FRESH_POINTER);
  return row?freshnessOfRow(row):{authority:'absent'};
 };
 try{
  const row=await one(db,FRESH_SQL);
  return row?freshnessOfRow(row):{authority:'absent'};
 }catch(error){
  const message=String(error?.message||error);
  if(/letterboxd_slot_event/i.test(message)){try{return await pointer();}catch{return {authority:'unreadable'};}}
  if(/no such table/i.test(message)){const auth=await readAuthority(source);if(auth.state==='legacy'||auth.state==='epg')return {authority:auth.state};return {authority:auth.reason==='unavailable'?'unreadable':'contradictory'};}
  return {authority:'unreadable'};
 }
}
// The exact pointer a scan started from, and the guard that re-asserts it in the batch of a replay (AIR-571 M1 review): {version, snapshotId, lastSuccessAt, revision, generation} | null.
export async function pointerPin(source){
 const db=database(source);
 if(!db)return null;
 try{
  // ONE read of the pointer and the authority: they are the same instant, never two reads that could straddle a transition.
  const row=await one(db,"SELECT c.version AS version, c.snapshot_id AS snapshot_id, c.last_success_at AS last_success_at, c.revision AS revision, a.mode AS mode, a.writes AS writes, a.generation AS generation, (SELECT COUNT(*) FROM watchlist_cas WHERE id=1) AS cas FROM watchlist_current c, watchlist_authority a WHERE c.id=1 AND a.id=1");
  if(!row||row.mode!=='d1'||row.writes!=='open'||Number(row.cas)!==1)return null;
  return {version:Number(row.version),snapshotId:row.snapshot_id??null,lastSuccessAt:row.last_success_at??null,revision:Number(row.revision),generation:Number(row.generation)};
 }catch{return null;}
}
// The guard of a replay: the pointer is still the one the scan started from AND the authority is still the same open generation (so a replay can never commit across a marker transition).
export const pointerGuard=pin=>[GUARD("CASE WHEN (SELECT COUNT(*) FROM watchlist_current WHERE id=1 AND version=? AND snapshot_id IS ? AND last_success_at IS ?)=1 AND (SELECT COUNT(*) FROM watchlist_authority WHERE id=1 AND mode='d1' AND writes='open' AND generation=?)=1 THEN 1 ELSE 0 END"),[pin.version,pin.snapshotId,pin.lastSuccessAt,pin.generation]];

// ---- publication ---------------------------------------------------------------------------------------------------------
// ADR 0186 decision 1: a complete scan result becomes the new snapshot, or a no-op. The caller proves completeness (every page, total, repeat read of page 1); this function never decides it.
// `scan` = {scanId, observedAt, runId?, slotKey?, completedAt?}; `ctx` = {now?, guards?, attemptId?, snapshotId?}. `films` = the ordered list of the scan.
// -> {ok:true,outcome:'committed',version,snapshotId,added,removed} | {ok:true,outcome:'no_change',version}
//  | {ok:false,reason:'closed'|'writes_held'|'shape'|'effects_pending'|'conflict'|'indeterminate'|'unavailable'|'admission_ledger_full'|'malformed'}
// AIR-770: the Discovery wake capability is proven by its OBJECTS, never by a schema_contract.version floor. The handoff migration (formerly 0058) is on hold and may
// come back under any later number, so a higher version proves nothing about it. All three objects absent is the proven inert state (no capture, the legacy effect set).
// Some but not all, or any unreadable catalogue, is invalid and fails closed. The absent guard is re-asserted inside the promotion batch, so a migration that lands
// between this read and the commit aborts the batch whole.
const WAKE_OBJECTS=['watchlist_discovery_wake','watchlist_discovery_wake_forward','watchlist_discovery_wake_no_delete'];
const WAKE_KINDS=Object.freeze({watchlist_discovery_wake:['table','watchlist_discovery_wake'],watchlist_discovery_wake_forward:['trigger','watchlist_discovery_wake'],watchlist_discovery_wake_no_delete:['trigger','watchlist_discovery_wake']});
// The three wake objects with their exact kinds and attached tables. A same-name view, or a trigger on another table, is not the capability.
export const wakeObjectsExact=rows=>Array.isArray(rows)&&rows.length===WAKE_OBJECTS.length&&WAKE_OBJECTS.every(name=>rows.some(row=>row?.name===name&&row.type===WAKE_KINDS[name][0]&&row.tbl_name===WAKE_KINDS[name][1]));
export const WAKE_CATALOGUE_SQL="SELECT type, name, tbl_name FROM sqlite_master WHERE name IN ("+WAKE_OBJECTS.map(name=>"'"+name+"'").join(',')+")";
const WAKE_ABSENT_GUARD="(SELECT COUNT(*) FROM sqlite_master WHERE name IN ("+WAKE_OBJECTS.map(name=>"'"+name+"'").join(',')+"))=0";
async function readDiscoveryWake(source){
 const db=database(source);
 if(!db)return {ok:false};
 // AIR-968: the three wake objects only move FORWARD once complete. A positive exact catalogue is reused inside an existing gateReuse; absence, a partial set and an unreadable catalogue are read every time. Mode and generation stay a fresh control-row read.
 if(peekSchemaFact(source,'watchlist_wake_objects')!==true){
  let rows;
  try{
   rows=(await db.prepare(WAKE_CATALOGUE_SQL).all())?.results;
  }catch{return {ok:false};}
  // A capability boundary needs an actual successful result array; a missing results member is not proof of absence.
  if(!Array.isArray(rows))return {ok:false};
  if(rows.length===0)return {ok:true,present:false,mode:'off',generation:0};
  if(!wakeObjectsExact(rows))return {ok:false};
  rememberSchemaFact(source,'watchlist_wake_objects',true);
 }
 let row;
 try{row=await one(db,'SELECT mode, generation, (SELECT COUNT(*) FROM watchlist_discovery_wake) AS n FROM watchlist_discovery_wake WHERE id=1');}catch{return {ok:false};}
 if(!row||Number(row.n)!==1||(row.mode!=='off'&&row.mode!=='capture')||!Number.isInteger(Number(row.generation))||Number(row.generation)<0)return {ok:false};
 return {ok:true,present:true,mode:row.mode,generation:Number(row.generation)};
}

// AIR-844 (ADR 0246 7.1, node I7): the Watchlist listing-evidence capability, proven by its OBJECTS exactly like the wake above. All
// seven objects absent is the proven inert state (no capture, the legacy promotion batch unchanged). Some but not all, an unreadable
// catalogue, a missing marker row or a malformed one is invalid and fails closed: an absent-guard re-asserted inside the promotion
// batch makes a migration landing between this read and the commit abort the batch whole. Seeded/captured evidence is written by
// src/watchlist-listing-evidence.js (dormant tooling); retention (ADR 0173) is never read or written here.
export const LISTING_OBJECTS=['watchlist_listing_evidence','watchlist_listing_evidence_immutable','watchlist_listing_evidence_no_delete','watchlist_listing_capability','watchlist_listing_capability_no_delete','watchlist_listing_capability_transition','watchlist_listing_seal_fence'];
const LISTING_KINDS=Object.freeze({watchlist_listing_evidence:['table','watchlist_listing_evidence'],watchlist_listing_evidence_immutable:['trigger','watchlist_listing_evidence'],watchlist_listing_evidence_no_delete:['trigger','watchlist_listing_evidence'],watchlist_listing_capability:['table','watchlist_listing_capability'],watchlist_listing_capability_no_delete:['trigger','watchlist_listing_capability'],watchlist_listing_capability_transition:['trigger','watchlist_listing_capability'],watchlist_listing_seal_fence:['trigger','watchlist_snapshot']});
export const listingObjectsExact=rows=>Array.isArray(rows)&&rows.length===LISTING_OBJECTS.length&&LISTING_OBJECTS.every(name=>rows.some(row=>row?.name===name&&row.type===LISTING_KINDS[name][0]&&row.tbl_name===LISTING_KINDS[name][1]));
export const LISTING_CATALOGUE_SQL="SELECT type, name, tbl_name FROM sqlite_master WHERE name IN ("+LISTING_OBJECTS.map(name=>"'"+name+"'").join(',')+")";
const LISTING_ABSENT_GUARD="(SELECT COUNT(*) FROM sqlite_master WHERE name IN ("+LISTING_OBJECTS.map(name=>"'"+name+"'").join(',')+"))=0";
export async function readListingCapability(source){
 const db=database(source);
 if(!db)return {ok:false};
 let rows;
 try{rows=(await db.prepare(LISTING_CATALOGUE_SQL).bind().all())?.results;}catch{return {ok:false};}
 if(!Array.isArray(rows))return {ok:false};
 if(rows.length===0)return {ok:true,present:false};
 if(!listingObjectsExact(rows))return {ok:false};
 let row;
 try{row=await one(db,'SELECT mode, generation, captured_through, (SELECT COUNT(*) FROM watchlist_listing_capability) AS n FROM watchlist_listing_capability WHERE id=1');}catch{return {ok:false};}
 if(!row||Number(row.n)!==1||(row.mode!=='capture'&&row.mode!=='sealed')||!Number.isInteger(Number(row.generation))||Number(row.generation)<0||!Number.isInteger(Number(row.captured_through))||Number(row.captured_through)<0)return {ok:false};
 return {ok:true,present:true,mode:row.mode,generation:Number(row.generation),capturedThrough:Number(row.captured_through)};
}

export async function publishSnapshot(source,films,scan,ctx={}){
 const db=database(source);
 if(!db)return {ok:false,reason:'unavailable'};
 const normalized=normalizeFilms(films);
 if(!normalized||!scan||typeof scan.scanId!=='string'||!scan.scanId||scan.scanId.length>100||typeof scan.observedAt!=='string'||!Number.isFinite(Date.parse(scan.observedAt)))return {ok:false,reason:'shape'};
 const extra=callerGuards(ctx);
 if(!extra)return {ok:false,reason:'shape'};
 const gate=await readAuthority(db);
 if(gate.state!=='d1')return {ok:false,reason:'closed'};
 if(gate.writes!=='open')return {ok:false,reason:'writes_held'};
 const now=ctx.now??Date.now(),stamp=iso(now);
 const digest=await listDigest(normalized);
 let current;
 try{current=await one(db,CURRENT_SQL);}catch{return {ok:false,reason:'unavailable'};}
 if(!current)return {ok:false,reason:'malformed'};
 const pointer=currentOf(current);
 // The same ORDERED list: no snapshot, member, change or effect rows. It first requires the causal effects of every promoted version to be drained, then advances last_success_at only.
 if(pointer.version>0&&pointer.listSha256===digest&&pointer.filmCount===normalized.length){
  if(pointer.effectsDrainedVersion<pointer.version)return {ok:false,reason:'effects_pending'};
  const completed=typeof scan.completedAt==='string'&&Number.isFinite(Date.parse(scan.completedAt))?scan.completedAt:stamp;
  const outcome=await fenced(db,[authorityGuard(gate.generation),...extra,
   [GUARD('(SELECT COUNT(*) FROM watchlist_current WHERE id=1 AND version=? AND revision=? AND effects_drained_version=version)'),[pointer.version,pointer.revision]],
   ['UPDATE watchlist_current SET last_success_at=CASE WHEN last_success_at IS NULL OR last_success_at<? THEN ? ELSE last_success_at END, last_success_run=?, last_success_slot=?, last_attempt_at=?, last_attempt_outcome=\'no_change\', revision=revision+1, updated_at=? WHERE id=1 AND version=? AND revision=?',[completed,completed,scan.runId??null,scan.slotKey??null,completed,stamp,pointer.version,pointer.revision]],
   [FENCE,[]]]);
  if(outcome==='ok')return {ok:true,outcome:'no_change',version:pointer.version};
  return {ok:false,reason:outcome==='conflict'?'conflict':'unavailable'};
 }
 // Admission ledger cap (ADR 0186 decision 5): refuse loudly, never drop an id.
 let previousRows=[];
 if(pointer.snapshotId){try{previousRows=await many(db,'SELECT ordinal, lid FROM watchlist_member WHERE snapshot_id=? ORDER BY ordinal',[pointer.snapshotId]);}catch{return {ok:false,reason:'unavailable'};}}
 const before=new Map(previousRows.map(row=>[row.lid,Number(row.ordinal)])),after=new Map(normalized.map(film=>[film.lid,film.ordinal]));
 const added=normalized.filter(film=>!before.has(film.lid)).map(film=>({lid:film.lid,ordinal:film.ordinal}));
 const removed=previousRows.filter(row=>!after.has(row.lid)).map(row=>({lid:row.lid,prevOrdinal:Number(row.ordinal)}));
 if(pointer.version>0&&!membersOk(previousRows,pointer.filmCount))return {ok:false,reason:'malformed'};
 let pendingNow;
 try{pendingNow=Number((await one(db,"SELECT COUNT(*) AS n FROM watchlist_admission_pending WHERE state='pending'"))?.n);}catch{return {ok:false,reason:'unavailable'};}
 // Only ids that do not already have a row add to the ledger; a returning id continues its own row.
 let fresh=0;
 if(added.length){
  // D1 allows 100 bound parameters per statement: the read is chunked (a promotion that adds more than 99 ids in one scan would otherwise fail on a real D1 with "too many SQL variables", found by the AIR-571 resource QA).
  const existing=new Set();
  try{for(let from=0;from<added.length;from+=LIMITS.inChunk){const chunk=added.slice(from,from+LIMITS.inChunk);for(const row of await many(db,'SELECT lid FROM watchlist_admission_pending WHERE lid IN ('+chunk.map(()=>'?').join(',')+')',chunk.map(item=>item.lid)))existing.add(row.lid);}}catch{return {ok:false,reason:'unavailable'};}
  fresh=added.filter(item=>!existing.has(item.lid)).length;
 }
 if(pendingNow+fresh>LIMITS.pendingCap)return {ok:false,reason:'admission_ledger_full'};

 const snapshotId=ctx.snapshotId??crypto.randomUUID(),attemptId=ctx.attemptId??snapshotId;
 const swept=await cleanupAbandoned(db,{now,guards:extra});
 if(!swept.ok)return swept;
 const stage=await fenced(db,[authorityGuard(gate.generation),...extra,['INSERT INTO watchlist_staging (snapshot_id, attempt_id, run_id, slot_key, expected_count, expected_sha256, started_at) VALUES (?,?,?,?,?,?,?)',[snapshotId,attemptId,scan.runId??null,scan.slotKey??null,normalized.length,digest,stamp]]]);
 if(stage!=='ok')return {ok:false,reason:stage==='conflict'?'conflict':'unavailable'};
 for(let at=0;at<normalized.length;at+=LIMITS.stageBatch){
  const slice=normalized.slice(at,at+LIMITS.stageBatch);
  const outcome=await fenced(db,[authorityGuard(gate.generation),...extra,...slice.map(film=>['INSERT INTO watchlist_member (snapshot_id, ordinal, lid, title, year, url) VALUES (?,?,?,?,?,?)',[snapshotId,film.ordinal,film.lid,film.title,film.year,film.url]])]);
  if(outcome!=='ok')return {ok:false,reason:outcome==='conflict'?'conflict':'unavailable'};
 }
 let staged;
 try{staged=await many(db,'SELECT ordinal, lid, title, year, url FROM watchlist_member WHERE snapshot_id=? ORDER BY ordinal',[snapshotId]);}catch{return {ok:false,reason:'unavailable'};}
 if(!membersOk(staged,normalized.length)||await listDigest(staged.map(filmOf))!==digest)return {ok:false,reason:'malformed'};

 const count=normalized.length,version=pointer.version+1;
 // ADR 0203: the effect set of this promotion is decided by the membership marker READ NOW and re-asserted INSIDE the promotion batch, so a switch that lands between this read and the commit aborts the batch whole
 // (a promotion can never carry the old effect set after the switch, nor the new one before it). An absent marker table (schema below 37) is the live effects with no extra statement.
 const marker=await readMembershipAuthority(db);
 if(!marker.ok)return {ok:false,reason:'unavailable'};
 const effectsFor=marker.present&&marker.mode==='sync'?[...EFFECTS,MEMBERSHIP_EFFECT]:EFFECTS;
 const markerGuard=marker.present?[[GUARD("(SELECT COUNT(*) FROM watchlist_membership_authority WHERE id=1 AND mode=? AND generation=?)"),[marker.mode,marker.generation]]]:[];
 const wake=await readDiscoveryWake(source);
 if(!wake.ok)return {ok:false,reason:'unavailable'};
 const capture=wake.present&&wake.mode==='capture';
 const wakeGuard=wake.present?[[GUARD('(SELECT COUNT(*) FROM watchlist_discovery_wake WHERE id=1 AND mode=? AND generation=?)=1'),[wake.mode,wake.generation]]]:[[GUARD(WAKE_ABSENT_GUARD),[]]];
 const listing=await readListingCapability(db);
 if(!listing.ok)return {ok:false,reason:'unavailable'};
 // Contiguous prefix (ADR 0246 7.1): a present capability captures only from the immediately preceding pointer version; a gap left
 // by an old-code publication refuses here (needs catch-up) instead of advancing captured_through past the missed predecessor.
 const listingGuard=listing.present?[[GUARD('(SELECT COUNT(*) FROM watchlist_listing_capability WHERE id=1 AND mode=? AND generation=? AND captured_through=?)=1'),[listing.mode,listing.generation,pointer.version]]]:[[GUARD(LISTING_ABSENT_GUARD),[]]];
 const statements=[
  authorityGuard(gate.generation),
  ...extra,
  ...markerGuard,
  ...wakeGuard,
  ...listingGuard,
  // The pointer: compare-and-swap on (version, revision). This is where the next version number is assigned.
  ['UPDATE watchlist_current SET version=?, snapshot_id=?, list_sha256=?, film_count=?, last_success_at=CASE WHEN last_success_at IS NULL OR last_success_at<? THEN ? ELSE last_success_at END, last_success_run=?, last_success_slot=?, last_attempt_at=?, last_attempt_outcome=\'committed\', revision=revision+1, updated_at=? WHERE id=1 AND version=? AND revision=?',[version,snapshotId,digest,count,scan.completedAt??stamp,scan.completedAt??stamp,scan.runId??null,scan.slotKey??null,scan.completedAt??stamp,stamp,pointer.version,pointer.revision]],
  [FENCE,[]],
  // The attempt's own staged rows must still be the whole list.
  [GUARD('CASE WHEN (SELECT COUNT(*) FROM watchlist_member WHERE snapshot_id=?)=? AND (SELECT COALESCE(MIN(ordinal),0) FROM watchlist_member WHERE snapshot_id=?)=0 AND (SELECT COALESCE(MAX(ordinal),-1) FROM watchlist_member WHERE snapshot_id=?)=?-1 AND (SELECT COUNT(DISTINCT lid) FROM watchlist_member WHERE snapshot_id=?)=? THEN 1 ELSE 0 END'),[snapshotId,count,snapshotId,snapshotId,count,snapshotId,count]],
  // ADR 0246 7.1 capture: one set-based statement over the attempt's staged members, then the captured_through advance, both BEFORE
  // the snapshot insert (post-seal the seal fence admits the insert only on the advanced prefix). The conflict target is source_key
  // only, so a duplicate keeps the first recorded witness while any other constraint failure aborts the whole promotion instead of
  // being silently skipped past an advanced prefix. No retention writer, Film attribution or effect drain is involved, so a
  // writer_closed retention or an unresolved id cannot lose evidence.
  ...(listing.present?[
   ['INSERT INTO watchlist_listing_evidence (source_key, witness_kind, witnessed_at, source_ref) SELECT \'letterboxd:\'||lid,\'publication\',?,? FROM watchlist_member WHERE snapshot_id=? ON CONFLICT(source_key) DO NOTHING',[scan.observedAt,scan.scanId,snapshotId]],
   ['UPDATE watchlist_listing_capability SET captured_through=?, updated_at=? WHERE id=1 AND mode=? AND generation=? AND captured_through=?',[version,stamp,listing.mode,listing.generation,pointer.version]],
  ]:[]),
  ['INSERT INTO watchlist_snapshot (snapshot_id, version, scan_id, observed_at, committed_at, film_count, list_sha256, prev_version, slot_key, run_id) VALUES (?,?,?,?,?,?,?,?,?,?)',[snapshotId,version,scan.scanId,scan.observedAt,stamp,count,digest,pointer.version,scan.slotKey??null,scan.runId??null]],
  ...added.map(item=>['INSERT INTO watchlist_change (snapshot_id, kind, lid, ordinal, prev_ordinal) VALUES (?,\'added\',?,?,NULL)',[snapshotId,item.lid,item.ordinal]]),
  ...removed.map(item=>['INSERT INTO watchlist_change (snapshot_id, kind, lid, ordinal, prev_ordinal) VALUES (?,\'removed\',?,NULL,?)',[snapshotId,item.lid,item.prevOrdinal]]),
  ...effectsFor.map(effect=>['INSERT INTO watchlist_effect (snapshot_id, effect, status, receipt, attempts, done_at) VALUES (?,?,\'pending\',NULL,0,NULL)',[snapshotId,effect]]),
  ...(capture?[['INSERT INTO watchlist_effect (snapshot_id, effect, status, receipt, attempts, done_at) VALUES (?,?,\'pending\',NULL,0,NULL)',[snapshotId,HANDOFF_EFFECT]]]:[]),
  // A new id enters the ledger once; a returning id continues its row as pending (a superseded or resolved row is re-opened by the new addition).
  ...added.map(item=>['INSERT INTO watchlist_admission_pending (lid, first_seen_snapshot_id, first_seen_version, state, attempts, next_retry_at, last_reason, resolved_by, updated_at) VALUES (?,?,?,\'pending\',0,NULL,NULL,NULL,?) ON CONFLICT(lid) DO UPDATE SET state=\'pending\', first_seen_snapshot_id=excluded.first_seen_snapshot_id, first_seen_version=excluded.first_seen_version, attempts=0, next_retry_at=NULL, last_reason=NULL, resolved_by=NULL, updated_at=excluded.updated_at WHERE state IN (\'superseded\')',[item.lid,snapshotId,version,stamp]]),
 ];
 if(statements.some(([,params])=>params.length>100))return {ok:false,reason:'unavailable'};
 const outcome=await fenced(db,statements);
 const done=()=>({ok:true,outcome:'committed',version,snapshotId,added:added.map(item=>item.lid),removed:removed.map(item=>item.lid)});
 if(outcome==='ok')return done();
 const kind=await classifyPublish(db,{snapshotId,expectedVersion:pointer.version});
 if(kind==='applied')return done();
 if(kind==='indeterminate')return {ok:false,reason:'indeterminate',snapshotId};
 return {ok:false,reason:outcome==='conflict'||kind==='superseded'?'conflict':'unavailable',snapshotId};
}

// ---- the causal effects journal -------------------------------------------------------------------------------------------
// The pending causal effects of every promoted snapshot, oldest version first, `limit` rows. Delivery (mirror, Events) is not here. -> {ok:true,effects:[{snapshotId,version,effect,attempts}]} | {ok:false,reason}
export async function pendingEffects(source,{limit=ALL_EFFECTS.length*4}={}){
 const db=database(source);
 if(!db)return {ok:false,reason:'unavailable'};
 let rows;
 try{rows=await many(db,"SELECT e.snapshot_id AS snapshotId, s.version AS version, e.effect AS effect, e.attempts AS attempts, e.receipt AS progress FROM watchlist_effect e JOIN watchlist_snapshot s ON s.snapshot_id=e.snapshot_id WHERE e."+ORDINARY_PENDING+" ORDER BY s.version, CASE e.effect WHEN 'scan_facts' THEN 1 WHEN 'retention' THEN 2 WHEN 'removal_enqueue' THEN 3 ELSE 4 END LIMIT ?",[Math.max(1,Math.min(200,limit))]);}
 catch{return {ok:false,reason:'unavailable'};}
 return {ok:true,effects:rows.map(row=>({snapshotId:row.snapshotId,version:Number(row.version),effect:row.effect,attempts:Number(row.attempts),progress:typeof row.progress==='string'&&row.progress?row.progress:null}))};
}
// Marks one effect done with the writer's receipt. Strictly in version order: refused when a lower version still has a pending effect, and, inside a version, when an earlier effect
// (scan_facts, then retention, then removal_enqueue) is pending. `effects_drained_version` advances in the same batch that marks the last effect of a version done.
// -> {ok:true,drained:boolean} | {ok:false,reason:'closed'|'writes_held'|'shape'|'out_of_order'|'unavailable'|'conflict'}
export async function completeEffect(source,{snapshotId,effect,receipt},ctx={}){
 const db=database(source);
 if(!db)return {ok:false,reason:'unavailable'};
 if(typeof snapshotId!=='string'||!ALL_EFFECTS.includes(effect)||typeof receipt!=='string'||!receipt||receipt.length>200)return {ok:false,reason:'shape'};
 const extra=callerGuards(ctx);
 if(!extra)return {ok:false,reason:'shape'};
 const gate=await readAuthority(db);
 if(gate.state!=='d1')return {ok:false,reason:'closed'};
 if(gate.writes!=='open')return {ok:false,reason:'writes_held'};
 let snapshot;
 try{snapshot=await one(db,'SELECT version FROM watchlist_snapshot WHERE snapshot_id=?',[snapshotId]);}catch{return {ok:false,reason:'unavailable'};}
 if(!snapshot)return {ok:false,reason:'shape'};
 const version=Number(snapshot.version),order=ALL_EFFECTS.indexOf(effect),earlier=ALL_EFFECTS.slice(0,order);
 const stamp=iso(ctx.now??Date.now());
 const lowerPending='(SELECT COUNT(*) FROM watchlist_effect e JOIN watchlist_snapshot s ON s.snapshot_id=e.snapshot_id WHERE e.'+ORDINARY_PENDING+' AND s.version<?)';
 const earlierPending=earlier.length?'(SELECT COUNT(*) FROM watchlist_effect WHERE snapshot_id=? AND status=\'pending\' AND effect IN ('+earlier.map(()=>'?').join(',')+'))':'0';
 const outcome=await fenced(db,[authorityGuard(gate.generation),...extra,
  [GUARD('CASE WHEN '+lowerPending+'=0 AND '+earlierPending+'=0 THEN 1 ELSE 0 END'),[version,...(earlier.length?[snapshotId,...earlier]:[])]],
  ['UPDATE watchlist_effect SET status=\'done\', receipt=?, attempts=attempts+1, done_at=? WHERE snapshot_id=? AND effect=? AND status=\'pending\'',[receipt,stamp,snapshotId,effect]],
  [FENCE,[]],
  ['UPDATE watchlist_current SET effects_drained_version=?, revision=revision+1, updated_at=? WHERE id=1 AND effects_drained_version<? AND (SELECT COUNT(*) FROM watchlist_effect e JOIN watchlist_snapshot s ON s.snapshot_id=e.snapshot_id WHERE e.'+ORDINARY_PENDING+' AND s.version<=?)=0',[version,stamp,version,version]],
 ]);
 if(outcome==='conflict')return {ok:false,reason:'out_of_order'};
 if(outcome!=='ok')return {ok:false,reason:'unavailable'};
 let row;
 try{row=await one(db,'SELECT effects_drained_version FROM watchlist_current WHERE id=1');}catch{return {ok:false,reason:'unavailable'};}
 return {ok:true,drained:Number(row?.effects_drained_version)>=version};
}
// Counts a failed attempt of one effect without changing its status. -> {ok:true} | {ok:false,reason}
// `progress` (optional, 1..200 chars) is the writer's resume point of a long effect: it is kept in the pending row's `receipt` column (a pending effect has no receipt yet; `completeEffect` overwrites it with the final one),
// so an effect larger than one call can continue where it stopped instead of restarting from its beginning.
export async function recordEffectAttempt(source,{snapshotId,effect,progress},ctx={}){
 const db=database(source);
 if(!db)return {ok:false,reason:'unavailable'};
 if(typeof snapshotId!=='string'||!ALL_EFFECTS.includes(effect))return {ok:false,reason:'shape'};
 const resume=progress==null?undefined:progress;
 if(resume!==undefined&&(typeof resume!=='string'||!resume||resume.length>200))return {ok:false,reason:'shape'};
 const extra=callerGuards(ctx);
 if(!extra)return {ok:false,reason:'shape'};
 const gate=await readAuthority(db);
 if(gate.state!=='d1')return {ok:false,reason:'closed'};
 if(gate.writes!=='open')return {ok:false,reason:'writes_held'};
 const outcome=await fenced(db,[authorityGuard(gate.generation),...extra,resume===undefined?['UPDATE watchlist_effect SET attempts=attempts+1 WHERE snapshot_id=? AND effect=? AND status=\'pending\'',[snapshotId,effect]]:['UPDATE watchlist_effect SET attempts=attempts+1, receipt=? WHERE snapshot_id=? AND effect=? AND status=\'pending\'',[resume,snapshotId,effect]]]);
 return outcome==='ok'?{ok:true}:{ok:false,reason:outcome==='conflict'?'conflict':'unavailable'};
}

// ---- the admission ledger (ADR 0186 decision 5) ---------------------------------------------------------------------------
// The due rows of the durable ledger of Letterboxd ids that still need a Film: `pending` and due (`next_retry_at` null or past), oldest first-seen version first, bounded. Read only.
// AIR-599: the admission step no longer passes `ageBefore`/`ageVersions` (age does not end a row); it passes `overdueBefore` and reads the `overdue` count instead.
// `ageBefore` (an ISO time) and `ageVersions` select, REGARDLESS of their retry time, the pending rows whose first-seen snapshot is older than the age bound (committed before `ageBefore`; when that snapshot is
// already pruned, first seen at least `ageVersions` versions ago): they are returned as `aged` so the age bound cannot be postponed by a retry time in the future.
// `firstSeenAt` is the commit time of the snapshot that first listed the id; it is null when that snapshot was already pruned (then `currentVersion` still bounds its age by versions).
// -> {ok:true,rows:[{lid,firstSeenSnapshotId,firstSeenVersion,firstSeenAt,attempts,lastReason}],aged:[...same shape],pending,currentVersion} | {ok:false,reason}
export async function dueAdmissions(source,{now=Date.now(),limit=3,ageBefore=null,ageVersions=null,agedLimit=20,overdueBefore=null,exclude=[]}={}){
 const db=database(source);
 if(!db)return {ok:false,reason:'unavailable'};
 if(!Array.isArray(exclude)||exclude.some(lid=>typeof lid!=='string'))return {ok:false,reason:'shape'};
 const cap=Math.min(Math.max(Number.isInteger(limit)?limit:3,1),20);
 const shape=row=>({lid:row.lid,firstSeenSnapshotId:row.first_seen_snapshot_id,firstSeenVersion:Number(row.first_seen_version),firstSeenAt:row.first_seen_at??null,attempts:Number(row.attempts),lastReason:row.last_reason,resolvedBy:row.resolved_by??null,updatedAt:row.updated_at});
 const COLUMNS='a.lid AS lid, a.first_seen_snapshot_id AS first_seen_snapshot_id, a.first_seen_version AS first_seen_version, a.attempts AS attempts, a.last_reason AS last_reason, a.updated_at AS updated_at, a.resolved_by AS resolved_by, s.committed_at AS first_seen_at';
 try{
  // ADR 0252 decision 10 (fairness is a property of the selection): rows that already carry more than the former attempt cap (a reopened legacy backlog) share the oldest-first queue and the per-step limit with the
  // healthy due rows: they may take at most half of the slots while healthy due rows exist, and every slot a healthy row does not need.
  const dueSql="SELECT "+COLUMNS+" FROM watchlist_admission_pending a LEFT JOIN watchlist_snapshot s ON s.snapshot_id=a.first_seen_snapshot_id WHERE a.state='pending' AND (a.next_retry_at IS NULL OR a.next_retry_at<=?) AND a.lid NOT IN (SELECT value FROM json_each(?)) AND a.attempts";
  // `exclude`: the ids the same step already offered and that did not move (one JSON bind: constant parameters however many were offered), so a later pass of the step reaches the next due rows.
  const excluded=JSON.stringify(exclude);
  const healthy=await many(db,dueSql+"<? ORDER BY a.first_seen_version, a.lid LIMIT ?",[iso(now),excluded,LEGACY_ATTEMPTS,cap]);
  const worn=await many(db,dueSql+">=? ORDER BY a.first_seen_version, a.lid LIMIT ?",[iso(now),excluded,LEGACY_ATTEMPTS,cap]);
  const reserved=Math.min(worn.length,Math.floor(cap/2));
  const picked=healthy.slice(0,cap-reserved);
  const rows=[...picked,...worn.slice(0,cap-picked.length)];
  const total=Number((await one(db,"SELECT COUNT(*) AS n FROM watchlist_admission_pending WHERE state='pending'"))?.n);
  const version=Number((await one(db,'SELECT version FROM watchlist_current WHERE id=1'))?.version);
  let aged=[];
  if(typeof ageBefore==='string'&&Number.isFinite(Date.parse(ageBefore))&&Number.isInteger(ageVersions)&&ageVersions>0&&Number.isInteger(version)){
   aged=(await many(db,"SELECT "+COLUMNS+" FROM watchlist_admission_pending a LEFT JOIN watchlist_snapshot s ON s.snapshot_id=a.first_seen_snapshot_id WHERE a.state='pending' AND ((s.committed_at IS NOT NULL AND s.committed_at<?) OR (s.committed_at IS NULL AND a.first_seen_version<=?)) ORDER BY a.first_seen_version, a.lid LIMIT ?",[ageBefore,version-ageVersions,Math.min(Math.max(Number.isInteger(agedLimit)?agedLimit:20,1),50)])).map(shape);
  }
  // AIR-599: the number of pending rows whose first-seen snapshot committed before `overdueBefore` (reported, never terminated). A pruned snapshot is not counted here.
  let overdue=null,overdueUnknown=null;
  if(typeof overdueBefore==='string'&&Number.isFinite(Date.parse(overdueBefore))){
   const row=await one(db,"SELECT COALESCE(SUM(s.committed_at<?),0) AS late, COALESCE(SUM(s.snapshot_id IS NULL),0) AS unknown FROM watchlist_admission_pending a LEFT JOIN watchlist_snapshot s ON s.snapshot_id=a.first_seen_snapshot_id WHERE a.state='pending'",[overdueBefore]);
   overdue=Number(row?.late)||0;overdueUnknown=Number(row?.unknown)||0;
  }
  return {ok:true,rows:rows.map(shape),aged,pending:total,overdue,overdueUnknown,currentVersion:Number.isInteger(version)?version:null};
 }catch{return {ok:false,reason:'unavailable'};}
}
// The ledger as the owner's identity work inventory reads it (ADR 0170): rows with the title and year of the film as its first-seen snapshot listed it, in keyset order (first-seen version, lid), READ PAGE BY PAGE.
// The filter is part of the SQL, never applied after a LIMIT: `filter` is one of `owner_review` (terminal), `waiting` (pending, retry time in the future), `retryable` (pending, due), `history` (resolved and
// superseded), `open` (pending and terminal) or `all`, and `after` is the keyset position `{version, lid}` of the last row of the previous page (null: the start). A page is `limit` rows; `more` says another page exists.
// `generation` is the Watchlist authority generation read in the same call, so a cursor can refuse to cross an authority switch. Read only.
// -> {ok:true,rows:[{lid,state,attempts,nextRetryAt,lastReason,resolvedBy,firstSeenSnapshotId,firstSeenVersion,firstSeenAt,updatedAt,title,year}],more,generation} | {ok:false,reason}
export const ADMISSION_FILTERS=['owner_review','waiting','retryable','history','open','all'];
export async function admissionInventory(source,{filter='open',after=null,limit=25,now=Date.now()}={}){
 const db=database(source);
 if(!db)return {ok:false,reason:'unavailable'};
 if(!ADMISSION_FILTERS.includes(filter))return {ok:false,reason:'shape'};
 if(after!==null&&!(Number.isInteger(after?.version)&&after.version>=0&&typeof after.lid==='string'))return {ok:false,reason:'shape'};
 const cap=Math.min(Math.max(Number.isInteger(limit)?limit:25,1),100);
 const where={owner_review:"a.state='terminal'",waiting:"a.state='pending' AND a.next_retry_at IS NOT NULL AND a.next_retry_at>?",retryable:"a.state='pending' AND (a.next_retry_at IS NULL OR a.next_retry_at<=?)",history:"a.state IN ('resolved','superseded')",open:"a.state IN ('pending','terminal')",all:'1=1'}[filter];
 const params=filter==='waiting'||filter==='retryable'?[iso(now)]:[];
 try{
  const gate=await one(db,'SELECT generation FROM watchlist_authority WHERE id=1');
  const keyset=after?' AND (a.first_seen_version>? OR (a.first_seen_version=? AND a.lid>?))':'';
  const rows=await many(db,"SELECT a.lid AS lid, a.state AS state, a.attempts AS attempts, a.next_retry_at AS next_retry_at, a.last_reason AS last_reason, a.resolved_by AS resolved_by, a.first_seen_snapshot_id AS first_seen_snapshot_id, a.first_seen_version AS first_seen_version, a.updated_at AS updated_at, s.committed_at AS first_seen_at, m.title AS title, m.year AS year FROM watchlist_admission_pending a LEFT JOIN watchlist_snapshot s ON s.snapshot_id=a.first_seen_snapshot_id LEFT JOIN watchlist_member m ON m.snapshot_id=a.first_seen_snapshot_id AND m.lid=a.lid WHERE "+where+keyset+" ORDER BY a.first_seen_version, a.lid LIMIT ?",[...params,...(after?[after.version,after.version,after.lid]:[]),cap+1]);
  return {ok:true,more:rows.length>cap,generation:Number(gate?.generation??0),rows:rows.slice(0,cap).map(row=>({lid:row.lid,state:row.state,attempts:Number(row.attempts),nextRetryAt:row.next_retry_at??null,lastReason:row.last_reason??null,resolvedBy:row.resolved_by??null,firstSeenSnapshotId:row.first_seen_snapshot_id,firstSeenVersion:Number(row.first_seen_version),firstSeenAt:row.first_seen_at??null,updatedAt:row.updated_at,title:row.title??null,year:row.year==null?null:Number(row.year)}))};
 }catch{return {ok:false,reason:'unavailable'};}
}
// One ledger transition of a `pending` row: still pending with a new retry time (a rate limit does not count an attempt: the caller passes the unchanged count), `resolved` with the writer's receipt
// reference, or `terminal` (no further automatic retry). Guarded by the authority and the caller's own guards. A row that is no longer pending is left alone (`already`).
// -> {ok:true,state} | {ok:true,already:true} | {ok:false,reason}
// AIR-599 (third review of PR #1009): the guard statement of a due row's token. It rides in the SAME batch as any write of the shared check document that applies this row's budget (its seed), so a seed read before an owner
// `requeue` or `dismiss` can never be installed after it: the batch fails (rolls back) while the row no longer holds the token. [sql, params] for the Ratings document store's `extra`.
export function admissionRowGuard({lid,attempts,updatedAt}){
 if(typeof lid!=='string'||!lid||!Number.isInteger(attempts)||typeof updatedAt!=='string'||!updatedAt)return null;
 return [GUARD("(SELECT COUNT(*) FROM watchlist_admission_pending WHERE lid=? AND state='pending' AND attempts=? AND updated_at=?)"+'=1'),[lid,attempts,updatedAt]];
}
// AIR-599 (review of PR #1009): `expect: {attempts, updatedAt}` is the token of the row as the caller READ it. With it the transition is installed only while the row still holds that token (a fence fails the batch otherwise:
// `{ok:false,reason:'conflict'}`), so a step that finished its check while an owner `requeue` or `dismiss` changed the row cannot overwrite the owner's decision.
export async function settleAdmission(source,{lid,state,attempts,nextRetryAt=null,reason=null,resolvedBy=null,now=Date.now(),expect=null},ctx={}){
 const db=database(source);
 if(!db)return {ok:false,reason:'unavailable'};
 if(typeof lid!=='string'||!lid||!['pending','resolved','terminal'].includes(state)||!Number.isInteger(attempts)||attempts<0)return {ok:false,reason:'shape'};
 if(expect!==null&&(!Number.isInteger(expect.attempts)||typeof expect.updatedAt!=='string'||!expect.updatedAt))return {ok:false,reason:'shape'};
 if(state==='resolved'&&(typeof resolvedBy!=='string'||!resolvedBy||resolvedBy.length>200))return {ok:false,reason:'shape'};
 if(nextRetryAt!==null&&!Number.isFinite(Date.parse(nextRetryAt)))return {ok:false,reason:'shape'};
 const extra=callerGuards(ctx);
 if(!extra)return {ok:false,reason:'shape'};
 const gate=await readAuthority(db);
 if(gate.state!=='d1')return {ok:false,reason:'closed'};
 if(gate.writes!=='open')return {ok:false,reason:'writes_held'};
 const outcome=await fenced(db,[authorityGuard(gate.generation),...extra,
  ["UPDATE watchlist_admission_pending SET state=?, attempts=?, next_retry_at=?, last_reason=?, resolved_by=CASE ? WHEN 'resolved' THEN ? WHEN 'keep' THEN resolved_by ELSE "+RELEASE_MARK+" END, updated_at=? WHERE lid=? AND state='pending'"+(expect?' AND attempts=? AND updated_at=?':''),[state,attempts,state==='pending'?nextRetryAt:null,reason==null?null:String(reason).slice(0,60),state==='resolved'?'resolved':(state==='pending'&&legacyUnknownMarked(resolvedBy)?'keep':'release'),state==='resolved'?resolvedBy:null,iso(now),lid,...(expect?[expect.attempts,expect.updatedAt]:[])]],
  ...(expect?[[FENCE,[]]]:[])]);
 if(outcome!=='ok')return {ok:false,reason:outcome==='conflict'?'conflict':'unavailable'};
 try{const row=await one(db,'SELECT state FROM watchlist_admission_pending WHERE lid=?',[lid]);return row?.state===state?{ok:true,state}:{ok:true,already:true};}catch{return {ok:false,reason:'unavailable'};}
}
// ADR 0252 decision 10: a legacy `terminal` row of the Watchlist ledger is classified POSITIVELY, mutually exclusively, in this order (the first match wins), from its stored last reason:
//   1 not reopened   the id is no longer on the CURRENT Watchlist (membership is preserved, never recreated); the row is also not `terminal` any more (resolved, superseded, requeued).
//   2 owner          `owner_dismissed` (the only business terminal this writer records: settlement writes `terminal` for an owner dismissal and, before ADR 0252, for the attempt cap). Stays, whatever its attempts.
//   3 age-only       `age_exceeded`, whatever the attempts, while the id is still on the list.
//   4 exhaustion     a reason in LEGACY_EXHAUSTION_REASONS: the cap wrote `terminal` for a transport stop, a not-now answer, `not_found` (gone) or a charged `definite` check reason, or `history_exhausted`.
//   5 unknown        everything else, including a NULL reason. NOT reopened in bulk: one reconciliation check per call, only for a row whose last write is older than the last backoff tier (UNKNOWN_RECHECK_MS), so
//                    the cadence is the last tier's; the check's typed outcome then classifies it (settlement runs unchanged on the reopened row and records the outcome).
// Classes 3 and 4 are reopened lazily, at most `limit` per call, oldest first, by ONE fenced write that moves `terminal` -> `pending` only while the observed state, attempts, reason and `updated_at` still match, the
// Sync epoch fence of `ctx` holds, and the id is STILL on the current Watchlist (the on-list predicate is part of the UPDATE itself, so a membership change in between matches nothing). Attempts, reason, retry time
// and resolved_by are preserved (nothing is cleared or reset); only the state and `updated_at` move. A concurrent owner dismissal, requeue or supersession changes the row token: the write matches nothing and the
// owner's decision stands. -> {ok:true,reopened,seen,classes:{age,exhaustion,unknown,owner}} | {ok:false,reason}
// The attempt count above which a row is a legacy/worn row for the selection's fairness only (the former cap of 6; it ends nothing).
const LEGACY_ATTEMPTS=6;
export const LEGACY_OWNER_TERMINAL_REASONS=Object.freeze(['owner_dismissed']);
export const LEGACY_AGE_REASONS=Object.freeze(['age_exceeded']);
// The known reasons the attempt cap wrote (inventory of the reason vocabulary of the shared check, `letterboxd-diary-identity.js`, the admission writers and the legacy report).
export const LEGACY_EXHAUSTION_REASONS=Object.freeze([
 // transport (and the legacy ambiguous pair)
 'forbidden','challenge','rate_limited','timeout','network_error','upstream_5xx','tmdb_unavailable','upstream_cooldown','fetch_failed','oversized','tmdb_fetch_failed',
 // not now (restated on a capped row)
 'deferred','unavailable','admission_closed','admission_unavailable','in_flight','admission_skipped','admission_held','diary_cap','epoch_fenced','persist_failed','owner_requeued','entry_changed','checking','ownership_changed','contended',
 // gone
 'not_found',
 // charged definite reasons
 'source_unavailable','redirect_loop','redirect','ownership_incomplete','finalize_refused','tmdb_missing','tmdb_invalid','title_missing','slug_missing','page_missing',
 'invalid_lid','lid_unverified','film_missing','evidence_unrecorded','link_interrupted',
 'settled_unexpected','attach_not_recorded','attach_root_invalid','admission_missing','lid_only_present','lid_only_page','lid_only_ownership_incomplete','lid_only_intent','ratings_tmdb_link','linking','check_failed','intent_moved',
 'unresolved','acquire_failed','cooldown_invalid','page_tools_missing',
 // the receipt-history exhaustion of ADR 0219/0207 (the refusal this record removes)
 'history_exhausted','operation_key_history_exhausted','operation_key_history_oversized',
]);
export const UNKNOWN_RECHECK_MS=48*3600000;
// The durable obligation of a reopened UNKNOWN legacy row (ADR 0252 decision 10, class 5), carried in the row's existing `resolved_by` column (null for every non-resolved row otherwise, and reset by an owner requeue): the row owes ONE
// reconciliation check at the last tier's cadence. The class is not re-guessed from strings later; an answered check (a settlement, a charged outcome) clears it, an unanswered one keeps it and waits the next tier.
export const LEGACY_UNKNOWN_MARK='legacy_unknown_recheck';
// Retained proof (ADR 0252: no evidence is destroyed): a row that already holds a `resolved_by` value keeps it behind the mark (`legacy_unknown_recheck|<value>`, bounded to the column's 200 characters); a row without one carries the bare mark.
// Releasing the mark (an answered check) restores the retained value, or NULL when there was none. No new column, no new schema.
export const legacyUnknownMarked=value=>typeof value==='string'&&(value===LEGACY_UNKNOWN_MARK||value.startsWith(LEGACY_UNKNOWN_MARK+'|'));
const MARK_PREFIX=LEGACY_UNKNOWN_MARK+'|';
// A proof the row already holds is retained VERBATIM behind the marker; one that cannot be encoded inside the column's 200 characters is never truncated (`MAX_RETAINED_PROOF`): the row is isolated instead (see `reopenLegacyTerminal`).
const MAX_RETAINED_PROOF=200-MARK_PREFIX.length;
const RELEASE_MARK="CASE WHEN substr(resolved_by,1,"+MARK_PREFIX.length+")='"+MARK_PREFIX+"' THEN substr(resolved_by,"+(MARK_PREFIX.length+1)+") WHEN resolved_by='"+LEGACY_UNKNOWN_MARK+"' THEN NULL ELSE resolved_by END";
// `attempts` matters only for class 4: a reason of the known set is the CAP's write only at or above the former cap (below it the row cannot have been ended by the cap, so it is not classified as exhaustion).
export function classifyLegacyTerminal(reason,attempts=Infinity){
 const r=reason==null?null:String(reason);
 if(r!==null&&LEGACY_OWNER_TERMINAL_REASONS.includes(r))return 'owner';
 if(r!==null&&LEGACY_AGE_REASONS.includes(r))return 'age';
 if(r!==null&&LEGACY_EXHAUSTION_REASONS.includes(r)&&Number(attempts)>=LEGACY_ATTEMPTS)return 'exhaustion';
 return 'unknown';
}
export async function reopenLegacyTerminal(source,{now=Date.now(),limit=1},ctx={}){
 const db=database(source);
 if(!db)return {ok:false,reason:'unavailable'};
 const size=Math.min(Math.max(Number.isInteger(limit)?limit:1,1),5);
 const extra=callerGuards(ctx);
 if(!extra)return {ok:false,reason:'shape'};
 let gate;
 try{gate=await readAuthority(db);}catch{return {ok:false,reason:'unavailable'};}
 if(gate.state!=='d1')return {ok:false,reason:'closed'};
 if(gate.writes!=='open')return {ok:false,reason:'writes_held'};
 const onList="EXISTS (SELECT 1 FROM watchlist_member m JOIN watchlist_current c ON c.id=1 AND m.snapshot_id=c.snapshot_id WHERE m.lid=lid_ref)";
 const onListOf=ref=>onList.replace('lid_ref',ref);
 const quoted=list=>list.map(reason=>"'"+reason+"'").join(',');
 let rows;
 // known classes first (3, 4), then unknown (5) ONLY when its last write is older than the last tier (the eligibility is part of the query, so ineligible rows never mask an eligible one); never the owner class; the id must be on the current list
 const knownSql="(a.last_reason IN ("+quoted(LEGACY_AGE_REASONS)+") OR (a.attempts>="+LEGACY_ATTEMPTS+" AND a.last_reason IN ("+quoted(LEGACY_EXHAUSTION_REASONS)+")))";
 const recheckBefore=iso(now-UNKNOWN_RECHECK_MS);
 try{rows=await many(db,"SELECT a.lid AS lid,a.attempts AS attempts,a.last_reason AS last_reason,a.updated_at AS updated_at FROM watchlist_admission_pending a WHERE a.state='terminal' AND (a.last_reason IS NULL OR a.last_reason NOT IN ("+quoted(LEGACY_OWNER_TERMINAL_REASONS)+")) AND "+onListOf('a.lid')+" AND ("+knownSql+" OR (a.updated_at<=? AND (a.resolved_by IS NULL OR length(a.resolved_by)<="+MAX_RETAINED_PROOF+"))) ORDER BY CASE WHEN "+knownSql+" THEN 0 ELSE 1 END, a.updated_at, a.first_seen_version, a.lid LIMIT ?",[recheckBefore,size]);}
 catch{return {ok:false,reason:'unavailable'};}
 const classes={age:0,exhaustion:0,unknown:0,owner:0,isolated:0};
 // Visible isolation (never truncation, never repair): an eligible UNKNOWN row whose existing `resolved_by` proof cannot be retained behind the marker inside the column's 200 characters stays `terminal` and untouched;
 // it is counted here every call and is still reported as an unknown terminal row by the owner report.
 try{const iso=await one(db,"SELECT COUNT(*) AS n FROM watchlist_admission_pending a WHERE a.state='terminal' AND (a.last_reason IS NULL OR a.last_reason NOT IN ("+quoted(LEGACY_OWNER_TERMINAL_REASONS)+")) AND NOT ("+knownSql+") AND a.updated_at<=? AND length(a.resolved_by)>"+MAX_RETAINED_PROOF+" AND "+onListOf('a.lid'),[recheckBefore]);classes.isolated=Number(iso?.n)||0;}catch{/* visibility only */}
 let reopened=0;
 for(const row of rows){
  const kind=classifyLegacyTerminal(row.last_reason,row.attempts);
  if(kind==='owner')continue;
  if(reopened>=size)break;
  // an unknown row is reconciled at the last tier's cadence, one per call, never in bulk
  if(kind==='unknown'&&reopened>0)continue;
  const outcome=await fenced(db,[authorityGuard(gate.generation),...extra,
   ["UPDATE watchlist_admission_pending SET state='pending', updated_at=?"+(kind==='unknown'?", next_retry_at=NULL, resolved_by=CASE WHEN resolved_by IS NULL THEN '"+LEGACY_UNKNOWN_MARK+"' WHEN resolved_by='"+LEGACY_UNKNOWN_MARK+"' OR substr(resolved_by,1,"+MARK_PREFIX.length+")='"+MARK_PREFIX+"' THEN resolved_by ELSE '"+MARK_PREFIX+"'||resolved_by END":"")+" WHERE lid=? AND state='terminal' AND attempts=? AND updated_at=? AND last_reason IS ? AND "+onListOf('watchlist_admission_pending.lid'),[iso(now),row.lid,Number(row.attempts),row.updated_at,row.last_reason??null]],
   [FENCE,[]]]);
  if(outcome==='ok'){reopened++;classes[kind]++;}
  else if(outcome!=='conflict')return {ok:false,reason:'unavailable'};
 }
 return {ok:true,reopened,seen:rows.length,classes};
}
// AIR-599: the film URLs the CURRENT Watchlist snapshot lists for some ids (read only): the authoritative same-lid evidence of the film slug when the first-seen snapshot is pruned. A pending id that left the list
// is not returned (current membership only; ADR 0264 keeps that row pending and due from first-seen evidence). -> {ok:true,urls:Map<lid,url>} | {ok:false,reason:'unavailable'}
export async function currentMemberUrls(source,lids){
 const db=database(source);
 if(!db)return {ok:false,reason:'unavailable'};
 if(!Array.isArray(lids)||!lids.length)return {ok:true,urls:new Map()};
 try{
  const rows=await many(db,'SELECT m.lid AS lid, m.url AS url FROM watchlist_member m JOIN watchlist_current c ON c.id=1 AND m.snapshot_id=c.snapshot_id WHERE m.lid IN ('+lids.map(()=>'?').join(',')+')',lids);
  return {ok:true,urls:new Map(rows.map(row=>[row.lid,row.url]))};
 }catch{return {ok:false,reason:'unavailable'};}
}
// AIR-599: the ledger facts of the Monitor (read only): pending rows that are due now, and pending rows whose first-seen snapshot committed before `overdueBefore` (reported, never terminated).
// `lastAnswerAt` (AIR-951): the newest `resolved` row, i.e. the last time the shared check is known to have succeeded for a Watchlist id (only a settlement writes it).
// -> {ok:true,pendingDue,oldestWorkAt,lastAnswerAt,overdue,overdueUnknown} | {ok:false,reason}
export async function admissionReport(source,{now=Date.now(),overdueBefore,retainedReasons=[]}){
 const db=database(source);
 if(!db)return {ok:false,reason:'unavailable'};
 try{
  // Work the shared check still owes an answer: rows due now, plus rows retained after a transport stop (their retry time may be in the future: they are still waiting, not done).
  const marks=retainedReasons.map(()=>'?').join(',');
  const workSql="a.state='pending' AND (a.next_retry_at IS NULL OR a.next_retry_at<=?"+(marks?' OR a.last_reason IN ('+marks+')':'')+')';
  const work=await one(db,"SELECT COUNT(*) AS n, MIN(s.committed_at) AS oldest, COALESCE(SUM(s.snapshot_id IS NULL),0) AS unknown FROM watchlist_admission_pending a LEFT JOIN watchlist_snapshot s ON s.snapshot_id=a.first_seen_snapshot_id WHERE "+workSql,[iso(now),...retainedReasons]);
  // LEFT JOIN: a row whose first-seen snapshot is gone (legacy rows pruned before AIR-599) has an UNKNOWN age; it is counted apart, never dropped from the report.
  const late=await one(db,"SELECT COALESCE(SUM(s.committed_at<?),0) AS late, COALESCE(SUM(s.snapshot_id IS NULL),0) AS unknown FROM watchlist_admission_pending a LEFT JOIN watchlist_snapshot s ON s.snapshot_id=a.first_seen_snapshot_id WHERE a.state='pending'",[overdueBefore]);
  const answer=await one(db,"SELECT MAX(updated_at) AS at FROM watchlist_admission_pending WHERE state='resolved'");
  return {ok:true,pendingDue:Number(work?.n)||0,oldestWorkAt:work?.oldest??null,lastAnswerAt:answer?.at??null,overdue:Number(late?.late)||0,overdueUnknown:Number(late?.unknown)||0};
 }catch{return {ok:false,reason:'unavailable'};}
}
// AIR-599 / ADR 0207 decision 4b (review of PR #1009): the owner `requeue` and `dismiss` of ledger rows are PLANNED here and COMMITTED by the caller in the same D1 batch as the write of the shared Diary check document
// (`LetterboxdFacts.ownerAction(..., {extra: plan.statements})`), so the two stores change together or not at all. Existing columns only. Each statement carries the compare-and-swap token of its row (`state`, `attempts`,
// `updated_at`) and is followed by a fence that fails the whole batch when it matched no row. `requeue` sets a pending or terminal row back to `pending` (attempts 0, due now, `last_reason = owner_requeued`). ADR 0264: current
// membership is not required. `dismiss` makes the row terminal as `owner_dismissed`.
// `rows` are the tokens the owner saw (watchlist lane); without them the CURRENT open rows of `lids` are read (an id with no open row has none).
// -> {ok:true,statements,tokens,skipped} | {ok:false,reason:'shape'|'closed'|'writes_held'|'unavailable'}
export async function ownerAdmissionPlan(source,{action,lids,rows=null,now=Date.now()}){
 const db=database(source);
 if(!db)return {ok:false,reason:'unavailable'};
 if(!['requeue','dismiss'].includes(action)||!Array.isArray(lids)||!lids.length||lids.length>50||lids.some(lid=>typeof lid!=='string'||!lid||lid.length>100))return {ok:false,reason:'shape'};
 if(rows!==null&&(!Array.isArray(rows)||rows.some(row=>!lids.includes(row?.lid)||!['pending','terminal'].includes(row.state)||!Number.isInteger(row.attempts)||row.attempts<0||typeof row.updatedAt!=='string'||!row.updatedAt)||new Set(rows.map(row=>row.lid)).size!==rows.length))return {ok:false,reason:'shape'};
 let gate;
 try{gate=await readAuthority(db);}catch{return {ok:false,reason:'unavailable'};}
 if(gate.state!=='d1')return {ok:false,reason:'closed'};
 if(gate.writes!=='open')return {ok:false,reason:'writes_held'};
 const skipped=[];
 let tokens=rows;
 if(tokens===null){
  try{
   const read=await many(db,"SELECT lid,state,attempts,updated_at FROM watchlist_admission_pending a WHERE a.state IN ('pending','terminal') AND a.lid IN ("+lids.map(()=>'?').join(',')+')',lids);
   tokens=read.map(row=>({lid:row.lid,state:row.state,attempts:Number(row.attempts),updatedAt:row.updated_at}));
  }catch{return {ok:false,reason:'unavailable'};}
 }
 const stamp=iso(now),statements=[];
 if(tokens.length)statements.push(authorityGuard(gate.generation));
 for(const row of tokens){
  if(action==='requeue')statements.push(["UPDATE watchlist_admission_pending SET state='pending', attempts=0, next_retry_at=NULL, last_reason='owner_requeued', resolved_by=NULL, updated_at=? WHERE lid=? AND state=? AND attempts=? AND updated_at=? AND state IN ('pending','terminal')",[stamp,row.lid,row.state,row.attempts,row.updatedAt]]);
  else statements.push(["UPDATE watchlist_admission_pending SET state='terminal', next_retry_at=NULL, last_reason='owner_dismissed', resolved_by=NULL, updated_at=? WHERE lid=? AND state=? AND attempts=? AND updated_at=? AND state IN ('pending','terminal')",[stamp,row.lid,row.state,row.attempts,row.updatedAt]]);
  statements.push([FENCE,[]]);
 }
 return {ok:true,statements,tokens,skipped};
}
// The ledger rows of some ids as they stand now (the readback of an owner action). Read only.
// -> {ok:true,rows:[{lid,state,attempts,nextRetryAt,lastReason,updatedAt}]} | {ok:false,reason}
export async function admissionRowsOf(source,lids){
 const db=database(source);
 if(!db)return {ok:false,reason:'unavailable'};
 if(!Array.isArray(lids)||!lids.length)return {ok:true,rows:[]};
 try{
  const read=await many(db,'SELECT lid,state,attempts,next_retry_at,last_reason,updated_at FROM watchlist_admission_pending WHERE lid IN ('+lids.map(()=>'?').join(',')+')',lids);
  return {ok:true,rows:read.map(row=>({lid:row.lid,state:row.state,attempts:Number(row.attempts),nextRetryAt:row.next_retry_at??null,lastReason:row.last_reason??null,updatedAt:row.updated_at}))};
 }catch{return {ok:false,reason:'unavailable'};}
}
// ADR 0264: a historical leave-superseded ledger row becomes `pending` again (same primary key) so `dueAdmissions` offers it without a Watchlist edit. `resolved` and `terminal` are untouched.
// Bounded: at most `LIMITS.inChunk` per call, and never enough to fill `pendingCap` (leaves `LEAVE_SUPERSEDED_RESERVE` for a later promotion). Oldest first-seen first.
// -> {ok:true,reopened,room} | {ok:false,reason}
export async function reopenLeaveSuperseded(source,{now=Date.now(),limit=LIMITS.inChunk}={},ctx={}){
 const db=database(source);
 if(!db)return {ok:false,reason:'unavailable'};
 const extra=callerGuards(ctx);
 if(!extra)return {ok:false,reason:'shape'};
 const size=Math.min(Math.max(Number.isInteger(limit)?limit:LIMITS.inChunk,1),LIMITS.inChunk);
 let gate;
 try{gate=await readAuthority(db);}catch{return {ok:false,reason:'unavailable'};}
 if(gate.state!=='d1')return {ok:false,reason:'closed'};
 if(gate.writes!=='open')return {ok:false,reason:'writes_held'};
 let pendingNow,superseded;
 try{
  pendingNow=Number((await one(db,"SELECT COUNT(*) AS n FROM watchlist_admission_pending WHERE state='pending'"))?.n)||0;
  superseded=await many(db,"SELECT lid,attempts,updated_at FROM watchlist_admission_pending WHERE state='superseded' ORDER BY first_seen_version, lid LIMIT ?",[size]);
 }catch{return {ok:false,reason:'unavailable'};}
 const room=Math.max(0,LIMITS.pendingCap-LEAVE_SUPERSEDED_RESERVE-pendingNow);
 const take=superseded.slice(0,Math.min(size,room));
 let reopened=0;
 const stamp=iso(now);
 for(const row of take){
  const outcome=await fenced(db,[authorityGuard(gate.generation),...extra,
   ["UPDATE watchlist_admission_pending SET state='pending', next_retry_at=NULL, updated_at=? WHERE lid=? AND state='superseded' AND attempts=? AND updated_at=?",[stamp,row.lid,Number(row.attempts),row.updated_at]],
   [FENCE,[]]]);
  if(outcome==='ok')reopened++;
  else if(outcome!=='conflict')return {ok:false,reason:'unavailable'};
 }
 return {ok:true,reopened,room,seen:superseded.length};
}
// Historical writer: leave no longer calls this (ADR 0264). The enum value remains for leftover rows; a returning add still reopens `superseded` through the promotion insert. -> {ok:true} | {ok:false,reason}
export async function supersedeAdmissions(source,{lids,now=Date.now()},ctx={}){
 const db=database(source);
 if(!db)return {ok:false,reason:'unavailable'};
 if(!Array.isArray(lids)||lids.some(lid=>typeof lid!=='string'||!lid)||lids.length>50)return {ok:false,reason:'shape'};
 if(!lids.length)return {ok:true};
 const extra=callerGuards(ctx);
 if(!extra)return {ok:false,reason:'shape'};
 const gate=await readAuthority(db);
 if(gate.state!=='d1')return {ok:false,reason:'closed'};
 if(gate.writes!=='open')return {ok:false,reason:'writes_held'};
 const outcome=await fenced(db,[authorityGuard(gate.generation),...extra,
  ["UPDATE watchlist_admission_pending SET state='superseded', next_retry_at=NULL, updated_at=? WHERE state='pending' AND lid IN ("+lids.map(()=>'?').join(',')+')',[iso(now),...lids]]]);
 return outcome==='ok'?{ok:true}:{ok:false,reason:outcome==='conflict'?'conflict':'unavailable'};
}

// ---- retention ------------------------------------------------------------------------------------------------------------
// The newest `keepSnapshots` promoted snapshots (with members, changes and effects) stay; older ones are deleted, but never a snapshot whose causal effects are not all done and never the current
// pointer. Bounded per call. -> {ok:true,removed} | {ok:false,reason}
export async function pruneSnapshots(source,ctx={}){
 const db=database(source);
 if(!db)return {ok:false,reason:'unavailable'};
 const extra=callerGuards(ctx);
 if(!extra)return {ok:false,reason:'shape'};
 const gate=await readAuthority(db);
 if(gate.state!=='d1')return {ok:false,reason:'closed'};
 if(gate.writes!=='open')return {ok:false,reason:'writes_held'};
 let old;
 try{old=await many(db,"SELECT snapshot_id FROM watchlist_snapshot WHERE version<=(SELECT COALESCE(MAX(version),0) FROM watchlist_snapshot)-? AND snapshot_id IS NOT (SELECT snapshot_id FROM watchlist_current WHERE id=1) AND snapshot_id NOT IN (SELECT snapshot_id FROM watchlist_effect WHERE status<>'done') AND snapshot_id NOT IN ("+LEDGER_REFS+") ORDER BY version LIMIT 5",[LIMITS.keepSnapshots]);}
 catch{return {ok:false,reason:'unavailable'};}
 let removed=0;
 for(const row of old){
  const outcome=await fenced(db,[authorityGuard(gate.generation),...extra,
   ['DELETE FROM watchlist_effect WHERE snapshot_id=?',[row.snapshot_id]],
   ['DELETE FROM watchlist_change WHERE snapshot_id=?',[row.snapshot_id]],
   ['DELETE FROM watchlist_member WHERE snapshot_id=?',[row.snapshot_id]],
   ['DELETE FROM watchlist_snapshot WHERE snapshot_id=?',[row.snapshot_id]],
   ['DELETE FROM watchlist_staging WHERE snapshot_id=?',[row.snapshot_id]]]);
  if(outcome!=='ok')return {ok:false,reason:outcome==='conflict'?'conflict':'unavailable'};
  removed++;
 }
 // AIR-599 (review of PR #1009): a snapshot a live ledger row names as its first sighting keeps its HEADER (version, commit time: the authoritative age of the queue place) after the rest is pruned; its members, changes and
 // effects are removed like any other old snapshot's. The 14-day report and the queue age therefore survive the retention bound. A header-only snapshot is not selected again (it has no members left to trim).
 let trimmed=0;
 try{
  const kept=await many(db,"SELECT s.snapshot_id AS snapshot_id FROM watchlist_snapshot s WHERE s.version<=(SELECT COALESCE(MAX(version),0) FROM watchlist_snapshot)-? AND s.snapshot_id IS NOT (SELECT snapshot_id FROM watchlist_current WHERE id=1) AND s.snapshot_id NOT IN (SELECT snapshot_id FROM watchlist_effect WHERE status<>'done') AND s.snapshot_id IN ("+LEDGER_REFS+") AND (EXISTS (SELECT 1 FROM watchlist_member m WHERE m.snapshot_id=s.snapshot_id) OR EXISTS (SELECT 1 FROM watchlist_change c WHERE c.snapshot_id=s.snapshot_id) OR EXISTS (SELECT 1 FROM watchlist_effect e WHERE e.snapshot_id=s.snapshot_id)) ORDER BY s.version LIMIT 5",[LIMITS.keepSnapshots]);
  for(const row of kept){
   const outcome=await fenced(db,[authorityGuard(gate.generation),...extra,
    ['DELETE FROM watchlist_effect WHERE snapshot_id=?',[row.snapshot_id]],
    ['DELETE FROM watchlist_change WHERE snapshot_id=?',[row.snapshot_id]],
    ['DELETE FROM watchlist_member WHERE snapshot_id=?',[row.snapshot_id]]]);
   if(outcome!=='ok')return {ok:false,reason:outcome==='conflict'?'conflict':'unavailable'};
   trimmed++;
  }
 }catch{return {ok:false,reason:'unavailable'};}
 return {ok:true,removed,trimmed};
}

// ---- the canonical membership projection (ADR 0203, AIR-582, schema 37) ------------------------------------------------------
// Storage only: the marker of WHO writes `watchlist_film`, the durable non-blocking handoff ledger of Letterboxd ids whose Film is not resolvable yet, and the two guarded steps of the rollout (baseline proof, switch).
// The writes of `watchlist_film` itself and of its per-film version fence belong to the Film writer (`setFilmMembership`), under the Film/Person marker, never here.
export const HANDOFF_MAX_ATTEMPTS=12;
export const HANDOFF_BATCH=50;
const MEMBERSHIP_CHECK="(SELECT COUNT(*) FROM watchlist_current WHERE id=1 AND version=? AND effects_drained_version=version)";
// -> {ok:true,present:false} (schema below 37: legacy, the Producer owns membership) | {ok:true,present:true,mode,generation,baselineVersion} | {ok:false}
export async function readMembershipAuthority(source){
 const db=database(source);
 if(!db)return {ok:false};
 let row;
 try{row=await one(db,'SELECT mode, generation, baseline_version FROM watchlist_membership_authority WHERE id=1');}
 catch(error){return /no such table/i.test(String(error?.message||error))?{ok:true,present:false}:{ok:false};}
 if(!row||(row.mode!=='producer'&&row.mode!=='sync')||!Number.isInteger(Number(row.generation)))return {ok:false};
 return {ok:true,present:true,mode:row.mode,generation:Number(row.generation),baselineVersion:row.baseline_version==null?null:Number(row.baseline_version)};
}
// The current version and the Letterboxd ids of the CURRENT snapshot (the only truth a late reconcile may apply). -> {ok:true,version,snapshotId,lids:Set,effectsDrainedVersion} | {ok:false,reason}
export async function readCurrentMembers(source){
 const db=database(source);
 if(!db)return {ok:false,reason:'unavailable'};
 try{
  const pointer=await one(db,CURRENT_SQL);
  if(!pointer)return {ok:false,reason:'malformed'};
  const rows=pointer.snapshot_id?await many(db,'SELECT lid FROM watchlist_member WHERE snapshot_id=?',[pointer.snapshot_id]):[];
  return {ok:true,version:Number(pointer.version),snapshotId:pointer.snapshot_id??null,lids:new Set(rows.map(row=>row.lid)),effectsDrainedVersion:Number(pointer.effects_drained_version)};
 }catch{return {ok:false,reason:'unavailable'};}
}
// Opens (or re-opens) the handoff of ADDED ids that could not be applied now. A pending row keeps its attempts; a settled or terminal one is re-opened by a new addition. -> {ok:true} | {ok:false,reason}
export async function recordMembershipHandoff(source,{lids,version,reason='unresolved',now=Date.now()},ctx={}){
 const db=database(source);
 if(!db)return {ok:false,reason:'unavailable'};
 if(!Array.isArray(lids)||lids.length>HANDOFF_BATCH||lids.some(lid=>typeof lid!=='string'||!lid||lid.length>100)||!Number.isInteger(version)||version<1)return {ok:false,reason:'shape'};
 if(!lids.length)return {ok:true};
 const extra=callerGuards(ctx);
 if(!extra)return {ok:false,reason:'shape'};
 const gate=await readAuthority(db);
 if(gate.state!=='d1')return {ok:false,reason:'closed'};
 if(gate.writes!=='open')return {ok:false,reason:'writes_held'};
 const stamp=iso(now),why=String(reason).slice(0,60);
 const outcome=await fenced(db,[authorityGuard(gate.generation),...extra,
  ...lids.map(lid=>["INSERT INTO watchlist_membership_handoff (lid, first_version, state, attempts, next_retry_at, reason, updated_at) VALUES (?,?,'pending',0,NULL,?,?) ON CONFLICT(lid) DO UPDATE SET state='pending', first_version=excluded.first_version, attempts=0, next_retry_at=NULL, reason=excluded.reason, updated_at=excluded.updated_at WHERE state IN ('settled','terminal')",[lid,version,why,stamp]])]);
 return outcome==='ok'?{ok:true}:{ok:false,reason:outcome==='conflict'?'conflict':'unavailable'};
}
// Hands EVERY change row of a version beyond `offset` (in the stored order of `readChanges`: added, then removed) to the durable handoff ledger in ONE set-based statement, without reading, resolving or writing a Film.
// This is what lets the `membership` effect complete in a bounded number of calls however large a valid version diff is (up to 500 additions, because of the admission ledger cap, and up to 5000 removals), so routine
// catch-up never starves the next 4/day scan behind the strict drain-before-scan rule. A pending row keeps its state; a settled or terminal one is re-opened. -> {ok:true} | {ok:false,reason}
export async function handoffVersionRemainder(source,{snapshotId,version,offset,reason='remainder',now=Date.now()},ctx={}){
 const db=database(source);
 if(!db)return {ok:false,reason:'unavailable'};
 if(typeof snapshotId!=='string'||!snapshotId||!Number.isInteger(version)||version<1||!Number.isInteger(offset)||offset<0)return {ok:false,reason:'shape'};
 const extra=callerGuards(ctx);
 if(!extra)return {ok:false,reason:'shape'};
 const gate=await readAuthority(db);
 if(gate.state!=='d1')return {ok:false,reason:'closed'};
 if(gate.writes!=='open')return {ok:false,reason:'writes_held'};
 const outcome=await fenced(db,[authorityGuard(gate.generation),...extra,
  ["INSERT INTO watchlist_membership_handoff (lid, first_version, state, attempts, next_retry_at, reason, updated_at) SELECT lid, ?, 'pending', 0, NULL, ?, ? FROM (SELECT lid FROM watchlist_change WHERE snapshot_id=? ORDER BY kind, COALESCE(ordinal, prev_ordinal) LIMIT -1 OFFSET ?) WHERE true ON CONFLICT(lid) DO UPDATE SET state='pending', first_version=excluded.first_version, attempts=0, next_retry_at=NULL, reason=excluded.reason, updated_at=excluded.updated_at WHERE state IN ('settled','terminal')",[version,String(reason).slice(0,60),iso(now),snapshotId,offset]]]);
 return outcome==='ok'?{ok:true}:{ok:false,reason:outcome==='conflict'?'conflict':'unavailable'};
}
// The due pending rows, oldest first. Read only. -> {ok:true,rows:[{lid,firstVersion,attempts,reason}],pending,terminal} | {ok:false,reason}
export async function dueMembershipHandoffs(source,{now=Date.now(),limit=8}={}){
 const db=database(source);
 if(!db)return {ok:false,reason:'unavailable'};
 try{
  const rows=await many(db,"SELECT lid, first_version, attempts, reason FROM watchlist_membership_handoff WHERE state='pending' AND (next_retry_at IS NULL OR next_retry_at<=?) ORDER BY first_version, lid LIMIT ?",[iso(now),Math.max(1,Math.min(HANDOFF_BATCH,limit))]);
  const counts=await one(db,"SELECT COALESCE(SUM(state='pending'),0) AS pending, COALESCE(SUM(state='terminal'),0) AS terminal FROM watchlist_membership_handoff");
  return {ok:true,rows:rows.map(row=>({lid:row.lid,firstVersion:Number(row.first_version),attempts:Number(row.attempts),reason:row.reason??null})),pending:Number(counts?.pending??0),terminal:Number(counts?.terminal??0)};
 }catch(error){return /no such table/i.test(String(error?.message||error))?{ok:true,rows:[],pending:0,terminal:0}:{ok:false,reason:'unavailable'};}
}
// Settles one pending row: `settled` (applied against the current snapshot), `terminal` (bounded attempts spent: waits for the baseline operator or an owner decision, nothing is guessed) or `pending` with a backoff.
export async function settleMembershipHandoff(source,{lid,state,attempts,nextRetryAt=null,reason=null,now=Date.now()},ctx={}){
 const db=database(source);
 if(!db)return {ok:false,reason:'unavailable'};
 if(typeof lid!=='string'||!lid||!['pending','settled','terminal'].includes(state)||!Number.isInteger(attempts)||attempts<0)return {ok:false,reason:'shape'};
 if(nextRetryAt!==null&&!Number.isFinite(Date.parse(nextRetryAt)))return {ok:false,reason:'shape'};
 const extra=callerGuards(ctx);
 if(!extra)return {ok:false,reason:'shape'};
 const gate=await readAuthority(db);
 if(gate.state!=='d1')return {ok:false,reason:'closed'};
 if(gate.writes!=='open')return {ok:false,reason:'writes_held'};
 const outcome=await fenced(db,[authorityGuard(gate.generation),...extra,
  ["UPDATE watchlist_membership_handoff SET state=?, attempts=?, next_retry_at=?, reason=?, updated_at=? WHERE lid=? AND state='pending'",[state,attempts,state==='pending'?nextRetryAt:null,reason==null?null:String(reason).slice(0,60),iso(now),lid]]]);
 return outcome==='ok'?{ok:true}:{ok:false,reason:outcome==='conflict'?'conflict':'unavailable'};
}
// ROLLOUT STEP 1 (owner GO): records that the one-time baseline reconciliation proved `watchlist_film` equal to Watchlist version `version`. Only while the marker is `producer`, only for the exact current version with every
// effect drained; the marker row keeps its mode and generation. -> {ok:true} | {ok:false,reason}
export async function recordMembershipBaseline(source,{version,now=Date.now()},ctx={}){
 const db=database(source);
 if(!db)return {ok:false,reason:'unavailable'};
 if(!Number.isInteger(version)||version<0)return {ok:false,reason:'shape'};
 const extra=callerGuards(ctx);
 if(!extra)return {ok:false,reason:'shape'};
 const gate=await readAuthority(db);
 if(gate.state!=='d1')return {ok:false,reason:'closed'};
 if(gate.writes!=='open')return {ok:false,reason:'writes_held'};
 const outcome=await fenced(db,[authorityGuard(gate.generation),...extra,
  [GUARD("CASE WHEN (SELECT COUNT(*) FROM watchlist_membership_authority WHERE id=1 AND mode='producer')=1 AND "+MEMBERSHIP_CHECK+"=1 THEN 1 ELSE 0 END"),[version]],
  ["UPDATE watchlist_membership_authority SET baseline_version=?, changed_at=? WHERE id=1 AND mode='producer'",[version,iso(now)]]]);
 return outcome==='ok'?{ok:true}:{ok:false,reason:outcome==='conflict'?'conflict':'unavailable'};
}
// ROLLOUT STEP 2 (owner GO): the switch of the writer. Refused unless the marker is `producer` at `expectedGeneration`, the baseline proof names exactly the current version and every effect of it is drained. After it the
// promotions carry the `membership` effect and the Film writer refuses every Producer membership write. Roll-forward only (there is no switch back in this change). -> {ok:true} | {ok:false,reason}
export async function activateMembershipSync(source,{expectedGeneration,version,now=Date.now()},ctx={}){
 const db=database(source);
 if(!db)return {ok:false,reason:'unavailable'};
 if(!Number.isInteger(expectedGeneration)||expectedGeneration<0||!Number.isInteger(version)||version<1)return {ok:false,reason:'shape'};
 const extra=callerGuards(ctx);
 if(!extra)return {ok:false,reason:'shape'};
 const gate=await readAuthority(db);
 if(gate.state!=='d1')return {ok:false,reason:'closed'};
 if(gate.writes!=='open')return {ok:false,reason:'writes_held'};
 const outcome=await fenced(db,[authorityGuard(gate.generation),...extra,
  [GUARD("CASE WHEN (SELECT COUNT(*) FROM watchlist_membership_authority WHERE id=1 AND mode='producer' AND generation=? AND baseline_version=?)=1 AND "+MEMBERSHIP_CHECK+"=1 THEN 1 ELSE 0 END"),[expectedGeneration,version,version]],
  ["UPDATE watchlist_membership_authority SET mode='sync', generation=generation+1, changed_at=? WHERE id=1 AND mode='producer' AND generation=?",[iso(now),expectedGeneration]]]);
 return outcome==='ok'?{ok:true}:{ok:false,reason:outcome==='conflict'?'conflict':'unavailable'};
}

// ---- one Film of the current list (AIR-649, the Film page) ----
// One statement by key for ONE resolved Film: the source marker, the current pointer with its snapshot head, the Film's own proved Letterboxd ids inside the current snapshot (UNIQUE (snapshot_id, lid)),
// whether any LISTED id is still unresolved (driven from the small non-final admission and handoff rows, never from the members), and the membership projection of the Film. It reads no list and counts no member:
// publishSnapshot proves in its own batch that the snapshot holds exactly `film_count` members, and a snapshot is immutable, so an equal head is that proof.
const CURRENT_ID='(SELECT snapshot_id FROM watchlist_current WHERE id=1)';
const listedOpen=table=>'EXISTS(SELECT 1 FROM '+table+" o WHERE o.state IN ('pending','terminal') AND EXISTS(SELECT 1 FROM watchlist_member m WHERE m.snapshot_id="+CURRENT_ID+' AND m.lid=o.lid))';
export const FILM_MEMBERSHIP_SQL="SELECT (SELECT json_object('mode',mode,'writes',writes,'generation',generation) FROM watchlist_authority WHERE id=1) AS source,"
 +"(SELECT json_object('version',c.version,'snapshotId',c.snapshot_id,'filmCount',c.film_count,'drained',c.effects_drained_version,'headVersion',s.version,'headCount',s.film_count) FROM watchlist_current c LEFT JOIN watchlist_snapshot s ON s.snapshot_id=c.snapshot_id WHERE c.id=1) AS pointer,"
 +'EXISTS(SELECT 1 FROM json_each(?) j CROSS JOIN watchlist_member m ON m.snapshot_id='+CURRENT_ID+' AND m.lid=j.value) AS listed,'
 +listedOpen('watchlist_admission_pending')+' AS admissions,'
 +listedOpen('watchlist_membership_handoff')+' AS handoffs,'
 +'(SELECT mode FROM watchlist_membership_authority WHERE id=1) AS projection,'
 +'EXISTS(SELECT 1 FROM watchlist_film WHERE film_id=?) AS projected';
export const filmMembershipStatement=({filmId,lids})=>[FILM_MEMBERSHIP_SQL,[JSON.stringify(lids),filmId]];
// Pure: that row -> {state, member, lag, reason?}. `member:false` only when nothing listed could still be this Film; everything unproved is `unknown`, and a source that is not served is `unavailable`.
// `lag` is true when the projection by `film.id` disagrees with the source, or the effects of the current version are not drained; it corrects neither side.
export function filmMembershipSection(row,{lids,lidOverflow=false}){
 const parse=value=>value==null?null:typeof value==='string'?JSON.parse(value):value;
 const source=parse(row?.source),p=parse(row?.pointer);
 const closed=reason=>({state:'unavailable',member:'unknown',lag:null,reason});
 if(source?.mode==='epg')return closed('source_epg_mode');
 if(source?.mode!=='d1')return closed('watchlist_unavailable');
 if(source.writes!=='open')return closed('source_held');
 const lagging=p!=null&&Number(p.drained)<Number(p.version);
 const unknown=reason=>({state:'unknown',member:'unknown',lag:lagging,reason});
 if(!p?.snapshotId||Number(p.version)===0||Number(p.headVersion)!==Number(p.version)||p.headCount==null||Number(p.headCount)!==Number(p.filmCount))return unknown('snapshot_incomplete');
 const member=Number(row.listed)===1;
 if(!member){
  if(!lids.length)return unknown('no_verified_alias');
  if(lidOverflow)return unknown('alias_overflow');
  if(Number(row.admissions)===1||Number(row.handoffs)===1)return unknown('unresolved_listed_ids');
 }
 const projected=row.projection==null?null:Number(row.projected)===1;
 return {state:'present',member,lag:lagging||(projected!==null&&projected!==member)};
}
