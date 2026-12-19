// ADR 0232, AIR-697. Durable occurrence receipts and the contiguous watermark. Capture off and a schema below 59 make every entry point a no-op.
// A deploy does not apply migration 0059 and does not set capture. Below schema 59 every call reports the contract absent and writes nothing.

// Same exact-kind wake check as watchlist-d1.js (the bundle cannot import): the table plus two triggers attached to it. A same-name view is not the capability.
const WAKE_KINDS={watchlist_discovery_wake:'table',watchlist_discovery_wake_forward:'trigger',watchlist_discovery_wake_no_delete:'trigger'};
const WAKE_CATALOGUE_SQL="SELECT type, name, tbl_name FROM sqlite_master WHERE name IN ('watchlist_discovery_wake','watchlist_discovery_wake_forward','watchlist_discovery_wake_no_delete')";
const wakeObjectsExact=rows=>Array.isArray(rows)&&rows.length===3&&Object.entries(WAKE_KINDS).every(([name,type])=>rows.some(row=>row?.name===name&&row.type===type&&row.tbl_name==='watchlist_discovery_wake'));
const GUARD=expression=>'INSERT INTO watchlist_cas (id, ok) SELECT 1, '+expression+' WHERE 1 ON CONFLICT(id) DO UPDATE SET ok=excluded.ok';
// Expiry is enforced by the database clock inside the fenced batch, never by a value the caller read earlier (the same expression as the Discovery re-arm).
const DB_NOW="(CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER))";
const DISCOVERY_FENCE="UPDATE discovery_authority SET generation=generation+1 WHERE id=1 AND mode='d1' AND cutover='open' AND generation=? AND programme_run_id=? AND published_programme_run_id=? AND EXISTS (SELECT 1 FROM discovery_lease WHERE id=1 AND lease_id=? AND expires_at>"+DB_NOW+" AND programme_run_id=?) AND EXISTS (SELECT 1 FROM published_epg_authority WHERE id=1 AND mode='d1' AND cutover='open' AND programme_run_id=?)";
const FENCE_SQL='UPDATE discovery_cas SET ok=changes() WHERE id=1';
const OBJECTS=['watchlist_discovery_ack','watchlist_discovery_ack_forward','watchlist_discovery_ack_no_delete','watchlist_discovery_ack_due','watchlist_effect_handoff','watchlist_discovery_watermark','watchlist_discovery_watermark_forward','watchlist_discovery_watermark_no_delete'];
// Terminal-write guards, evaluated inside the fenced batch. The occurrence is live only while no later change or receipt of the same lid exists and the lid is a member of the current snapshot
// (add v1, remove v2, re-add v3: v1 is superseded and cannot settle on v3's membership). The identity is live only while the trusted Letterboxd claim still resolves to the stored Film.
const OCCURRENCE_LIVE=" AND NOT EXISTS (SELECT 1 FROM watchlist_discovery_ack n WHERE n.lid=watchlist_discovery_ack.lid AND n.watchlist_version>watchlist_discovery_ack.watchlist_version) AND NOT EXISTS (SELECT 1 FROM watchlist_change c2 JOIN watchlist_snapshot s2 ON s2.snapshot_id=c2.snapshot_id WHERE c2.lid=watchlist_discovery_ack.lid AND s2.version>watchlist_discovery_ack.watchlist_version) AND EXISTS (SELECT 1 FROM watchlist_current cur JOIN watchlist_snapshot s3 ON s3.version=cur.version JOIN watchlist_member m ON m.snapshot_id=s3.snapshot_id WHERE cur.id=1 AND m.lid=watchlist_discovery_ack.lid)";
const IDENTITY_LIVE=" AND EXISTS (SELECT 1 FROM film_external_id e WHERE e.scheme='letterboxd' AND e.value=watchlist_discovery_ack.lid AND e.trusted=1 AND e.conflicting=0 AND COALESCE((SELECT r.to_film_id FROM film_redirect r WHERE r.from_id=e.film_id), e.film_id)=? AND NOT EXISTS (SELECT 1 FROM film_external_id x WHERE x.scheme='letterboxd' AND x.value=e.value AND (x.conflicting=1 OR (x.trusted=1 AND x.film_id<>e.film_id))))";
// A settled `ready` receipt is bound to the same proof the settlement read. The typed showing clause is the binder's captured plan: the show's references are a tuple of that plan and every capture still matches (`validitySql` is `singlePlanValiditySql`, the existing guard, not a second resolver). Without that plan the clause matches nothing. The legacy clause is the storage-key seek, and a retired TMDB alias is not a current claim. The readiness clause re-reads the exact core rows and metadata values that `usableCoreReadiness` judged.
const legacyShow=count=>{const n=Math.max(1,count|0);return " AND EXISTS (SELECT 1 FROM published_epg_show h WHERE h.programme_run_id=? AND h.film_id IN ("+Array.from({length:n},()=>'?').join(',')+"))";};
const CANONICAL_SHOW=" AND EXISTS (SELECT 1 FROM published_epg_show h WHERE h.programme_run_id=? AND h.canonical_film_id=? AND h.canonical_film_id IS NOT NULL AND (h.source_lid IS NOT NULL OR h.source_tmdb IS NOT NULL) AND EXISTS (SELECT 1 FROM json_each(json_extract(?, '$.t')) t WHERE h.source_lid IS json_extract(t.value,'$[0]') AND h.source_tmdb IS json_extract(t.value,'$[1]') AND json_extract(t.value,'$[2]')=?))";
const LEGACY_CLAIM=" AND EXISTS (SELECT 1 FROM film_external_id e WHERE e.film_id=? AND e.trusted=1 AND e.conflicting=0 AND ((e.scheme='tmdb' AND ('tmdb_'||e.value)=?) OR (e.scheme='letterboxd' AND e.value=?)) AND NOT EXISTS (SELECT 1 FROM tmdb_retirement_decision r WHERE e.scheme='tmdb' AND r.film_id=e.film_id AND r.movie_id=e.value AND r.kind='retire' AND NOT EXISTS (SELECT 1 FROM tmdb_retirement_decision s WHERE s.supersedes_seq=r.seq)))";
const READINESS_PIN=" AND EXISTS (SELECT 1 FROM film_metadata m WHERE m.film_id=? AND m.year IS ? AND m.runtime IS ? AND m.synopsis IS ? AND m.poster IS ? AND m.url IS ? AND m.genres_json IS ?) AND (SELECT COUNT(*) FROM catalog_enrichment_state s WHERE s.film_id=? AND s.part='core' AND s.status<>'not_applicable')=? AND NOT EXISTS (SELECT 1 FROM catalog_enrichment_state s WHERE s.film_id=? AND s.part='core' AND s.status<>'not_applicable' AND NOT EXISTS (SELECT 1 FROM json_each(?) j WHERE s.source=json_extract(j.value,'$.source') AND s.slot=json_extract(j.value,'$.slot') AND s.status=json_extract(j.value,'$.status') AND s.updated_at=json_extract(j.value,'$.updatedAt'))) AND EXISTS (SELECT 1 FROM film_external_id e WHERE e.film_id=? AND e.trusted=1 AND e.conflicting=0 AND e.scheme IN ('tmdb','letterboxd'))";
export function servingClauses(guard){
 if(!guard||(guard.mode!=='canonical'&&guard.mode!=='legacy')||typeof guard.filmId!=='string'||!guard.filmId||!guard.pin)return {sql:' AND 0',binds:[]};
 const pin=guard.pin;
 const ids=[guard.filmId,...(Array.isArray(guard.storageIds)?guard.storageIds.filter(id=>typeof id==='string'&&id&&id!==guard.filmId):[])];
 const canonical=guard.mode==='canonical'&&typeof guard.plan==='string'&&guard.plan&&typeof guard.validitySql==='string'&&guard.validitySql;
 const show=canonical?CANONICAL_SHOW:guard.mode==='canonical'?' AND 0':legacyShow(ids.length);
 const showBinds=canonical?[guard.programmeGeneration,guard.filmId,guard.plan,guard.filmId]:guard.mode==='canonical'?[]:[guard.programmeGeneration,...ids];
 const claimSql=canonical||guard.mode==='canonical'?'':ids.slice(1).map(()=>LEGACY_CLAIM).join('');
 const claimBinds=canonical||guard.mode==='canonical'?[]:ids.slice(1).flatMap(id=>[guard.filmId,id,id]);
 const proof=canonical?["UPDATE discovery_cas SET ok=CASE WHEN "+guard.validitySql+" THEN 1 ELSE 0 END WHERE id=1",[guard.plan]]:null;
 return {sql:show+claimSql+READINESS_PIN,binds:[...showBinds,...claimBinds,guard.filmId,pin.year??null,pin.runtime??null,pin.synopsis??null,pin.poster??null,pin.url??null,pin.genresJson??null,guard.filmId,pin.coreCount,guard.filmId,pin.coreJson,guard.filmId],proof};
}
const HAS_ACK='EXISTS (SELECT 1 FROM watchlist_discovery_ack a WHERE a.snapshot_id=c.snapshot_id AND a.kind=c.kind AND a.lid=c.lid AND a.watchlist_version=s.version)';

const database=source=>source&&typeof source.prepare==='function'?source:(source?.DB&&typeof source.DB.prepare==='function'?source.DB:null);
// AIR-968: this module is bundled without imports. Positive schema facts reuse the existing operation-scoped env.gateReuse; nothing is stored outside that scope.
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
// AIR-968: one acknowledgement operation reads the catalogue once, then every receipt re-reads it. A local scope reuses that positive answer for this operation only. A raw D1 binding is left unchanged. The caller's env is not mutated, so a later canonical writer still takes a fresh writer gate.
export function withAckSchemaScope(source){
 if(!source||source.gateReuse||typeof source.prepare==='function')return source;
 const create=typeof FilmPersonAuthority!=='undefined'&&typeof FilmPersonAuthority.createGateReuse==='function'?FilmPersonAuthority.createGateReuse:()=>({ttlMs:5000,now:()=>Date.now(),facts:new Map(),stats:{hits:0,misses:0,drops:0,factHits:0,factMisses:0}});
 return {...source,gateReuse:create()};
}
const one=async(db,sql,params=[])=>db.prepare(sql).bind(...params).first();
const many=async(db,sql,params=[])=>{const out=await db.prepare(sql).bind(...params).all();return out?.results??[];};
const iso=ms=>new Date(ms).toISOString();

async function fenced(db,statements){
 if(typeof db.batch!=='function')return 'unavailable';
 try{await db.batch(statements.map(([sql,params])=>db.prepare(sql).bind(...params)));return 'ok';}
 catch(error){
  if(/write_uncertain|outcome is unknown/i.test(String(error?.message||error)))return 'uncertain';
  if(/CHECK constraint failed|UNIQUE constraint failed|FOREIGN KEY|watchlist_discovery_ack_regress|watchlist_discovery_watermark_leap|watchlist_discovery_wake_regress/i.test(String(error?.message||error)))return 'conflict';
  return 'unavailable';
 }
}

// AIR-770: the acknowledgement capability is proven by its OBJECTS and their types, never by a schema_contract.version floor. The acknowledgement migration (formerly 0059)
// is on hold and may return under any later number, so a higher version proves nothing about it. All eight objects absent is the proven inert state at any version. All
// eight present with their exact kinds and tables, on top of the complete wake singleton, is the capability. Any other combination (some objects, a wrong kind or table,
// acknowledgement objects without the wake singleton) is malformed and fails closed; an unreadable catalogue is unavailable.
const ACK_KINDS={
 watchlist_discovery_ack:['table','watchlist_discovery_ack'],watchlist_discovery_ack_forward:['trigger','watchlist_discovery_ack'],watchlist_discovery_ack_no_delete:['trigger','watchlist_discovery_ack'],
 watchlist_discovery_ack_due:['index','watchlist_discovery_ack'],watchlist_effect_handoff:['index','watchlist_effect'],
 watchlist_discovery_watermark:['table','watchlist_discovery_watermark'],watchlist_discovery_watermark_forward:['trigger','watchlist_discovery_watermark'],watchlist_discovery_watermark_no_delete:['trigger','watchlist_discovery_watermark'],
};
export async function readAckSchema(source){
 const db=database(source);
 if(!db)return {ok:false,reason:'unavailable'};
 try{
  // AIR-968: a complete acknowledgement object set plus the exact wake singleton only moves FORWARD. That positive catalogue answer is reused inside an existing gateReuse. Absence, a partial set, a wrong kind and an unreadable catalogue are not kept. The wake mode, generation and watermark count stay fresh.
  if(peekSchemaFact(source,'watchlist_ack_schema')!==true){
   const catalogue=(await db.prepare("SELECT type, name, tbl_name FROM sqlite_master WHERE name IN ("+OBJECTS.map(()=>'?').join(',')+")").bind(...OBJECTS).all())?.results;
   if(!Array.isArray(catalogue))return {ok:false,reason:'malformed'};
   const found=catalogue;
   if(found.length===0)return {ok:true,present:false};
   if(found.length!==OBJECTS.length)return {ok:false,reason:'malformed'};
   for(const row of found){
    const expected=ACK_KINDS[row.name];
    if(!expected||row.type!==expected[0]||row.tbl_name!==expected[1])return {ok:false,reason:'malformed'};
   }
   if(!wakeObjectsExact((await db.prepare(WAKE_CATALOGUE_SQL).all())?.results))return {ok:false,reason:'malformed'};
   rememberSchemaFact(source,'watchlist_ack_schema',true);
  }
  const wake=await one(db,"SELECT mode, generation FROM watchlist_discovery_wake WHERE id=1");
  const marks=Number((await one(db,'SELECT COUNT(*) AS n FROM watchlist_discovery_watermark'))?.n);
  if(!wake||(wake.mode!=='off'&&wake.mode!=='capture')||!Number.isInteger(Number(wake.generation))||marks>1)return {ok:false,reason:'malformed'};
  return {ok:true,present:true};
 }catch{return {ok:false,reason:'unavailable'};}
}

async function writerEpoch(db,claimed){
 if(!Number.isInteger(claimed)||claimed<0)return null;
 const row=await one(db,"SELECT epoch FROM letterboxd_sync_mode WHERE id=1 AND mode='cloudflare' AND epoch=?",[claimed]);
 return row?Number(row.epoch):null;
}

async function openWatchlist(db,ctx){
 const gate=await one(db,"SELECT generation, writes FROM watchlist_authority WHERE id=1 AND mode='d1'");
 const wake=await one(db,"SELECT mode, generation FROM watchlist_discovery_wake WHERE id=1");
 const pointer=await one(db,'SELECT version FROM watchlist_current WHERE id=1');
 if(!gate||!wake||!pointer)return {ok:false,reason:'unavailable'};
 if(gate.writes==='held')return {ok:false,reason:'held'};
 if(gate.writes!=='open'||(wake.mode!=='off'&&wake.mode!=='capture'))return {ok:false,reason:'unavailable'};
 const epoch=await writerEpoch(db,ctx?.epoch);
 if(epoch===null)return {ok:false,reason:'epoch'};
 return {ok:true,generation:Number(gate.generation),mode:wake.mode,wakeGeneration:Number(wake.generation),version:Number(pointer.version),epoch};
}

const EPOCH="(SELECT COUNT(*) FROM letterboxd_sync_mode WHERE id=1 AND mode='cloudflare' AND epoch=?)=1";

const whole=value=>Number.isInteger(value)&&value>=0;
// The pins an approved activation binds into the batch. Absent for the historical callers, which keep the values `openWatchlist` just read.
export function activationExpect(expect){
 if(expect===undefined)return null;
 if(!expect||typeof expect!=='object'||expect.wakeMode!=='off'||expect.watermarkRows!==0||expect.handoffRows!==0||expect.ackRows!==0)return false;
 if(!whole(expect.schema)||!whole(expect.authorityGeneration)||!whole(expect.wakeGeneration)||!whole(expect.pointerVersion)||!whole(expect.epoch))return false;
 return expect;
}

// Opens capture and installs the watermark at one version in one batch. With `ctx.expect` that version and every other pin are the approved values, re-checked inside the batch, not the values a later read happened to see. A watermark that already exists was committed by another call: `already_installed`, never this call's success.
export async function installWatermark(source,ctx={}){
 const db=database(source);
 const approved=activationExpect(ctx.expect);
 if(approved===false)return {ok:false,reason:'pin_mismatch'};
 const schema=await readAckSchema(source);
 if(!schema.ok)return schema;
 if(!schema.present)return {ok:true,outcome:'absent'};
 const open=await openWatchlist(db,ctx);
 if(!open.ok)return open;
 if(approved&&(open.generation!==approved.authorityGeneration||open.wakeGeneration!==approved.wakeGeneration||open.version!==approved.pointerVersion||open.epoch!==approved.epoch||open.mode!=='off'))return {ok:false,reason:'pin_mismatch'};
 if(typeof ctx.beforeBatch==='function')await ctx.beforeBatch();
 const existing=await one(db,'SELECT version FROM watchlist_discovery_watermark WHERE id=1');
 if(existing)return {ok:true,outcome:'already_installed',version:Number(existing.version),committed:false};
 const captured=await one(db,"SELECT 1 AS n FROM watchlist_effect WHERE effect='discovery_handoff'");
 if((open.mode==='capture'&&!approved)||captured)return {ok:false,reason:'captured'};
 const pins=approved||{authorityGeneration:open.generation,wakeGeneration:open.wakeGeneration,pointerVersion:open.version,epoch:open.epoch};
 const stamp=iso(ctx.now??Date.now());
 const guard="(SELECT COUNT(*) FROM watchlist_authority WHERE id=1 AND mode='d1' AND writes='open' AND generation=?)=1 AND (SELECT COUNT(*) FROM watchlist_discovery_wake WHERE id=1 AND mode='off' AND generation=?)=1 AND (SELECT COUNT(*) FROM watchlist_current WHERE id=1 AND version=?)=1 AND (SELECT COUNT(*) FROM watchlist_discovery_watermark)=0 AND (SELECT COUNT(*) FROM watchlist_effect WHERE effect='discovery_handoff')=0 AND (SELECT COUNT(*) FROM watchlist_discovery_ack)=0 AND "+EPOCH+(approved?" AND (SELECT version FROM schema_contract WHERE id=1)=? AND (SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND name='watchlist_discovery_ack_lid' AND tbl_name='watchlist_discovery_ack')=1 AND (SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND name='watchlist_change_lid' AND tbl_name='watchlist_change')=1":"");
 const outcome=await fenced(db,[
  [GUARD(guard),[pins.authorityGeneration,pins.wakeGeneration,pins.pointerVersion,pins.epoch,...(approved?[approved.schema]:[])]],
  ["UPDATE watchlist_discovery_wake SET mode='capture', generation=generation+1, updated_at=? WHERE id=1 AND mode='off'",[stamp]],
  ['INSERT INTO watchlist_discovery_watermark (id, version, updated_at) VALUES (1, ?, ?)',[pins.pointerVersion,stamp]],
 ]);
 if(outcome==='uncertain')return {ok:false,reason:'uncertain',committed:null};
 if(outcome!=='ok')return {ok:false,reason:outcome==='conflict'?'conflict':'unavailable',committed:false};
 return {ok:true,outcome:'installed',version:pins.pointerVersion,committed:true};
}

// One exact change becomes a durable receipt. Pending is a receipt. Settlement and a due re-pin both require the identity and programme pin the row already stores.
export async function acknowledgeChange(source,{snapshotId,kind,lid,version,state,dueAt=null,programmeGeneration,identity=null,expectedIdentity=null,expectedProgramme=null,expectedRevision=null,reason=null,breach=null,metadataState=null,servingState=null,occurrenceLive=false,identityLive=false,servingGuard=null},ctx={}){
 const db=database(source);
 const schema=await readAckSchema(source);
 if(!schema.ok)return schema;
 if(!schema.present)return {ok:false,reason:'absent'};
 if(typeof snapshotId!=='string'||(kind!=='added'&&kind!=='removed')||typeof lid!=='string'||!lid||!Number.isInteger(version)||version<1)return {ok:false,reason:'shape'};
 if(!['pending','settled','cancelled','failed'].includes(state)||typeof programmeGeneration!=='string'||!programmeGeneration)return {ok:false,reason:'shape'};
 if(identity!==null&&(typeof identity!=='string'||!identity))return {ok:false,reason:'shape'};
 if(state==='pending'&&(typeof dueAt!=='string'||dueAt.length!==24))return {ok:false,reason:'shape'};
 if((state==='failed'||state==='cancelled')&&(typeof reason!=='string'||!reason))return {ok:false,reason:'shape'};
 if(state==='settled'&&(identity===null||metadataState!=='ready'||(servingState!=='ready'&&servingState!=='absent')))return {ok:false,reason:'shape'};
 if(typeof ctx.leaseId!=='string'||!ctx.leaseId)return {ok:false,reason:'shape'};
 const now=ctx.now??Date.now();
 const stop=typeof ctx.shouldStop==='function'?ctx.shouldStop:()=>false;
 const timed=typeof ctx.timedCommit==='function'?ctx.timedCommit:write=>write();
 const discovery=await one(db,"SELECT generation, programme_run_id, published_programme_run_id FROM discovery_authority WHERE id=1 AND mode='d1' AND cutover='open'");
 const lease=await one(db,'SELECT lease_id, expires_at, programme_run_id FROM discovery_lease WHERE id=1');
 const published=await one(db,"SELECT programme_run_id FROM published_epg_authority WHERE id=1 AND mode='d1' AND cutover='open'");
 if(!discovery||!lease||!published||lease.lease_id!==ctx.leaseId||Number(lease.expires_at)<=now||lease.programme_run_id!==programmeGeneration||discovery.published_programme_run_id!==programmeGeneration||published.programme_run_id!==programmeGeneration||discovery.programme_run_id!==programmeGeneration)return {ok:false,reason:'closed'};
 const existing=await one(db,'SELECT identity, programme_generation, state, revision FROM watchlist_discovery_ack WHERE snapshot_id=? AND kind=? AND lid=? AND watchlist_version=?',[snapshotId,kind,lid,version]);
 if(!existing&&state!=='pending')return {ok:false,reason:'shape'};
 if(existing&&!Number.isInteger(expectedRevision))return {ok:false,reason:'shape'};
 const stamp=iso(now);
 const fence=[DISCOVERY_FENCE,[Number(discovery.generation),programmeGeneration,programmeGeneration,ctx.leaseId,programmeGeneration,programmeGeneration]];
 const proved=[FENCE_SQL,[]];
 const settledOk="(?<>'settled' OR (? IS NOT NULL AND ?='ready' AND ? IN ('ready','absent') AND COALESCE(closed_at,(SELECT closed_at FROM letterboxd_slot WHERE slot_key=watchlist_discovery_ack.slot_key)) IS NOT NULL AND COALESCE((SELECT status FROM letterboxd_slot WHERE slot_key=watchlist_discovery_ack.slot_key AND closed_at IS NOT NULL), CASE WHEN closed_at IS NOT NULL THEN slot_status END)='finished'))";
 const serving=servingGuard?servingClauses({...servingGuard,programmeGeneration}):{sql:'',binds:[]};
 const mutation=existing
  ?["UPDATE watchlist_discovery_ack SET identity=?, programme_generation=?, state=?, due_at=?, reason=?, breach=COALESCE(?, breach), metadata_state=?, serving_state=?, revision=revision+1, updated_at=?, closed_at=COALESCE(closed_at,(SELECT closed_at FROM letterboxd_slot WHERE slot_key=watchlist_discovery_ack.slot_key AND closed_at IS NOT NULL)), slot_status=CASE WHEN closed_at IS NULL THEN COALESCE((SELECT status FROM letterboxd_slot WHERE slot_key=watchlist_discovery_ack.slot_key AND closed_at IS NOT NULL), slot_status) ELSE slot_status END WHERE snapshot_id=? AND kind=? AND lid=? AND watchlist_version=? AND state='pending' AND programme_generation=? AND identity IS ? AND revision=? AND "+settledOk+(occurrenceLive?OCCURRENCE_LIVE:'')+(identityLive?IDENTITY_LIVE:'')+serving.sql,[identity,programmeGeneration,state,dueAt,reason,breach,metadataState,servingState,stamp,snapshotId,kind,lid,version,expectedProgramme,expectedIdentity,expectedRevision,state,identity,metadataState,servingState,...(identityLive?[identity]:[]),...serving.binds]]
  :["INSERT INTO watchlist_discovery_ack (snapshot_id, kind, lid, watchlist_version, slot_key, committed_at, closed_at, slot_status, identity, programme_generation, state, due_at, reason, breach, metadata_state, serving_state, revision, updated_at) SELECT c.snapshot_id, c.kind, c.lid, s.version, s.slot_key, s.committed_at, slot.closed_at, COALESCE(slot.status,'unclosed'), ?, ?, 'pending', ?, ?, ?, ?, ?, 1, ? FROM watchlist_change c JOIN watchlist_snapshot s ON s.snapshot_id=c.snapshot_id AND s.version=? AND s.version>(SELECT version FROM watchlist_discovery_watermark WHERE id=1) JOIN watchlist_effect e ON e.snapshot_id=c.snapshot_id AND e.effect='discovery_handoff' AND e.status='pending' LEFT JOIN letterboxd_slot slot ON slot.slot_key=s.slot_key WHERE c.snapshot_id=? AND c.kind=? AND c.lid=? ",[identity,programmeGeneration,dueAt,reason,breach,metadataState,servingState,stamp,version,snapshotId,kind,lid]];
 if(stop())return {ok:false,reason:'stopped'};
 if(typeof ctx.beforeBatch==='function')await ctx.beforeBatch();
 if(stop())return {ok:false,reason:'stopped'};
 const outcome=await timed(()=>fenced(db,[fence,proved,...(serving.proof?[serving.proof]:[]),mutation,[FENCE_SQL,[]]]));
 if(outcome!=='ok')return {ok:false,reason:outcome==='conflict'?'conflict':'unavailable'};
 if(!existing&&!(await one(db,'SELECT 1 AS n FROM watchlist_discovery_ack WHERE snapshot_id=? AND kind=? AND lid=? AND watchlist_version=?',[snapshotId,kind,lid,version])))return {ok:false,reason:'conflict'};
 return {ok:true};
}

const NEXT="SELECT s.snapshot_id AS snapshot_id, e.status AS status, e.receipt AS receipt, slot.closed_at AS closed_at FROM watchlist_snapshot s LEFT JOIN watchlist_effect e ON e.snapshot_id=s.snapshot_id AND e.effect='discovery_handoff' LEFT JOIN letterboxd_slot slot ON slot.slot_key=s.slot_key WHERE s.version=?";

// Marks the next handoff done once every change has a durable receipt, including a still-pending one. A handoff already done while the watermark is behind is corruption: the supported batch commits both or neither. A hole is a gap, not idle.
export async function reconcileHandoff(source,ctx={}){
 const db=database(source);
 const schema=await readAckSchema(source);
 if(!schema.ok)return schema;
 if(!schema.present)return {ok:true,outcome:'absent'};
 const open=await openWatchlist(db,ctx);
 if(!open.ok)return open;
 if(open.mode!=='capture')return {ok:true,outcome:'off'};
 let watermark;
 try{watermark=await one(db,'SELECT version FROM watchlist_discovery_watermark WHERE id=1');}
 catch{return {ok:false,reason:'unavailable'};}
 if(!watermark)return {ok:false,reason:'uninstalled'};
 const at=Number(watermark.version);
 if(at===open.version)return {ok:true,outcome:'idle',version:at};
 if(at>open.version)return {ok:false,reason:'gap'};
 const version=at+1;
 let next;
 try{next=await one(db,NEXT,[version]);}
 catch{return {ok:false,reason:'unavailable'};}
 if(!next)return {ok:false,reason:'gap',version:at};
 if(!next.status)return {ok:false,reason:'gap',version:at};
 if(next.status==='done')return {ok:false,reason:'corrupt',version:at};
 if(!next.closed_at)return {ok:false,reason:'slot',version:at};
 const missing=await one(db,'SELECT 1 AS n FROM watchlist_change c JOIN watchlist_snapshot s ON s.snapshot_id=c.snapshot_id WHERE s.version=? AND NOT '+HAS_ACK,[version]);
 if(missing)return {ok:true,outcome:'waiting',version:at};
 const stamp=iso(ctx.now??Date.now());
 const outcome=await fenced(db,[
  [GUARD("(SELECT COUNT(*) FROM watchlist_authority WHERE id=1 AND mode='d1' AND writes='open' AND generation=?)=1 AND (SELECT COUNT(*) FROM watchlist_discovery_wake WHERE id=1 AND mode='capture' AND generation=?)=1 AND (SELECT version FROM watchlist_discovery_watermark WHERE id=1)=? AND "+EPOCH+" AND (SELECT COUNT(*) FROM watchlist_snapshot s JOIN letterboxd_slot slot ON slot.slot_key=s.slot_key WHERE s.version=? AND slot.closed_at IS NOT NULL AND NOT EXISTS (SELECT 1 FROM watchlist_change c WHERE c.snapshot_id=s.snapshot_id AND NOT "+HAS_ACK+"))=1 AND (SELECT COUNT(*) FROM watchlist_effect e JOIN watchlist_snapshot s ON s.snapshot_id=e.snapshot_id WHERE s.version=? AND e.effect='discovery_handoff' AND e.status='pending')=1"),[open.generation,open.wakeGeneration,at,open.epoch,version,version]],
  ["UPDATE watchlist_effect SET status='done', receipt='discovery-ack', attempts=attempts+1, done_at=? WHERE snapshot_id=? AND effect='discovery_handoff' AND status='pending'",[stamp,next.snapshot_id]],
  ['UPDATE watchlist_discovery_watermark SET version=version+1, updated_at=? WHERE id=1 AND version=?',[stamp,at]],
 ]);
 if(outcome!=='ok')return {ok:false,reason:outcome==='conflict'?'conflict':'unavailable'};
 return {ok:true,outcome:'advanced',version};
}

// One indexed existence check and the next due time. A missing schema, a missing baseline or an unreadable read is not idle.
export async function readHandoffSummary(source){
 const db=database(source);
 const schema=await readAckSchema(source);
 if(!schema.ok)return schema;
 if(!schema.present)return {ok:true,present:false,idle:false};
 try{
  const watermark=await one(db,'SELECT version FROM watchlist_discovery_watermark WHERE id=1');
  const current=await one(db,'SELECT version FROM watchlist_current WHERE id=1');
  const wake=await one(db,"SELECT mode, generation FROM watchlist_discovery_wake WHERE id=1");
  const pendingHandoff=Boolean(await one(db,"SELECT 1 AS n FROM watchlist_effect INDEXED BY watchlist_effect_handoff WHERE effect='discovery_handoff' AND status<>'done' LIMIT 1"));
  const nextDue=(await one(db,"SELECT due_at AS due FROM watchlist_discovery_ack INDEXED BY watchlist_discovery_ack_due WHERE state='pending' ORDER BY due_at LIMIT 1"))?.due??null;
  if(!current||!Number.isInteger(Number(current.version))||!wake||!Number.isInteger(Number(wake.generation)))return {ok:false,reason:'unavailable',idle:false};
  const at=watermark?Number(watermark.version):null;
  return {ok:true,present:true,idle:false,capture:wake.mode,captureGeneration:Number(wake.generation),baseline:at===null?'missing':'installed',watermark:at,current:Number(current.version),sourceAhead:at!==null&&Number(current.version)>at,pendingHandoff,nextDue};
 }catch{return {ok:false,reason:'unavailable',idle:false};}
}

// AIR-811 (ADR 0244 decisions 5 and 6, owner choice O-2a): the Films of KNOWN unsettled occurrences, read through the SAME schema probe and summary as the Discovery re-arm. Three outcomes, never conflated:
//   {ok:true, present:false}        proven complete absence of the acknowledgement objects: inert, no occurrence exists;
//   {ok:false, reason}              a partial (malformed) schema, an unreadable catalogue or a failed read: UNKNOWN, never absence and never success;
//   {ok:true, present:true, films}  a PAGE of the pending acknowledgements (index `watchlist_discovery_ack_due`, oldest due first, keyset `after`, at most `limit`), each resolved to its surviving Film.
// A Film is listed only when its identity is PROVEN: exactly one trusted, non-conflicting Letterboxd claim names it, and its redirect chain (bounded, cycle-free) ends at a Film that exists. An occurrence whose identity is not
// resolved, is ambiguous, whose redirect chain cannot be followed or whose survivor is missing counts as `unresolved`: that is UNKNOWN, so `complete` is false and a Film not listed is unknown, never absent. `complete` is also
// false when more pages remain (`next` is the keyset cursor of the next page) and when the acknowledgement materialization is behind (a handoff effect not yet done, or the Watchlist ahead of the watermark): an occurrence may
// exist that no acknowledgement row records yet. Capture `off` does not hide a recorded pending acknowledgement: it only stops new occurrences, so it is never an absence signal.
const REDIRECT_HOPS=5;
// CANDIDATE-SPECIFIC verdict (ADR 0244 decision 6): for the given Film ids, which of them hold a known unsettled occurrence, and is the ABSENCE of the others proven? Two statements over the pending acknowledgements, no paging of the list:
// every pending lid is walked to its survivor in SQL (one trusted non-conflicting Letterboxd claim, a redirect chain of at most REDIRECT_HOPS hops, an existing survivor); the lids that do not resolve are counted (`unresolved`).
// `complete` (absence proven for every id that is not a positive) is true only with nothing unresolved and the acknowledgement materialization not behind, the same conditions as the whole-list read.
// ONE traversal of the pending set serves both statements (the pending rows come from the `(state, due_at)` index, each lid is resolved through the unique trusted-claim index and the redirect primary key: roughly P x (1 + hops) indexed
// probes for P pending lids, no scan of any other table, and nothing proportional to the candidate count). The nearest `due` of each lid is carried in the CTE, so the positives need no second pass over the acknowledgements.
export const WALK=`WITH RECURSIVE pend(lid,due) AS (SELECT a.lid,MIN(a.due_at) FROM watchlist_discovery_ack a INDEXED BY watchlist_discovery_ack_due WHERE a.state='pending' GROUP BY a.lid),
 walk(lid,due,node,hop) AS (SELECT p.lid,p.due,e.film_id,0 FROM pend p JOIN film_external_id e ON e.scheme='letterboxd' AND e.value=p.lid AND e.trusted=1 AND e.conflicting=0 UNION ALL SELECT w.lid,w.due,r.to_film_id,w.hop+1 FROM walk w JOIN film_redirect r ON r.from_id=w.node WHERE w.hop<${REDIRECT_HOPS}),
 landed(lid,due,node) AS (SELECT w.lid,w.due,w.node FROM walk w WHERE NOT EXISTS (SELECT 1 FROM film_redirect r WHERE r.from_id=w.node) AND EXISTS (SELECT 1 FROM film f WHERE f.id=w.node))`;
export const CANDIDATE_CAP=500;
export async function readOccurrencesFor(source,{filmIds=[]}={}){
 const summary=await readHandoffSummary(source);
 if(!summary.ok)return {ok:false,reason:summary.reason};
 if(!summary.present)return {ok:true,present:false,films:[],complete:true,unresolved:0};
 const db=database(source);
 try{
  const unique=[...new Set(filmIds)];
  // more candidates than one statement serves is not silently complete: the omitted ones are not looked up, so absence is not proven for anything (`complete` false, `omitted` counts them)
  const ids=unique.slice(0,CANDIDATE_CAP),omitted=unique.length-ids.length;
  const rows=await many(db,`${WALK} SELECT 'u' AS k,NULL AS film_id,COUNT(*) AS n,NULL AS due FROM pend p WHERE NOT EXISTS (SELECT 1 FROM landed l WHERE l.lid=p.lid) UNION ALL SELECT 'f',l.node,COUNT(*),MIN(l.due) FROM landed l WHERE l.node IN (SELECT value FROM json_each(?)) GROUP BY l.node`,[JSON.stringify(ids)]);
  const unresolved=Number(rows.find(row=>row.k==='u')?.n??0);
  const films=rows.filter(row=>row.k==='f').map(row=>({filmId:row.film_id,dueAt:row.due})).sort((x,y)=>x.dueAt<y.dueAt?-1:x.dueAt>y.dueAt?1:x.filmId<y.filmId?-1:1);
  const materialized=summary.baseline==='installed'&&!summary.pendingHandoff&&!summary.sourceAhead;
  return {ok:true,present:true,films,complete:unresolved===0&&materialized&&omitted===0,unresolved,materialized,omitted,capture:summary.capture,next:null};
 }catch{return {ok:false,reason:'unavailable'};}
}
export async function readUnsettledOccurrences(source,{limit=50,after=null}={}){
 const summary=await readHandoffSummary(source);
 if(!summary.ok)return {ok:false,reason:summary.reason};
 if(!summary.present)return {ok:true,present:false,films:[],complete:true,unresolved:0};
 const db=database(source),cap=Math.max(1,Math.min(100,Number(limit)||50));
 try{
  const cursor=after&&typeof after==='object'?[String(after.due??''),String(after.snapshotId??''),String(after.kind??''),String(after.lid??'')]:['','','',''];
  const pending=await many(db,"SELECT a.lid AS lid, a.due_at AS due, a.snapshot_id AS snapshot_id, a.kind AS kind FROM watchlist_discovery_ack a INDEXED BY watchlist_discovery_ack_due WHERE a.state='pending' AND (a.due_at,a.snapshot_id,a.kind,a.lid)>(?,?,?,?) ORDER BY a.due_at,a.snapshot_id,a.kind,a.lid LIMIT ?",[...cursor,cap+1]);
  const rows=pending.slice(0,cap),more=pending.length>cap;
  const lids=[...new Set(rows.map(row=>row.lid))];
  const claims=new Map();
  if(lids.length){
   for(const row of await many(db,"SELECT e.value AS lid, e.film_id AS film_id FROM film_external_id e WHERE e.scheme='letterboxd' AND e.trusted=1 AND e.conflicting=0 AND e.value IN (SELECT value FROM json_each(?))",[JSON.stringify(lids)])){
    if(!claims.has(row.lid))claims.set(row.lid,new Set());
    claims.get(row.lid).add(row.film_id);
   }
  }
  // the survivor of every claimed Film: follow `film_redirect` hop by hop (bounded, cycle-free) and prove the survivor exists
  // every claimed Film is walked on its OWN path (bounded, with its own visited set): converging paths, a claim already at the survivor and an intermediate claimed node never share or overwrite one another's origin
  const survivors=new Map();
  let walkers=[...new Set([...claims.values()].flatMap(set=>[...set]))].map(id=>({id,at:id,seen:new Set([id])}));
  for(let hop=0;hop<=REDIRECT_HOPS&&walkers.length;hop++){
   const nodes=[...new Set(walkers.map(walker=>walker.at))];
   const redirects=new Map((await many(db,"SELECT from_id, to_film_id FROM film_redirect WHERE from_id IN (SELECT value FROM json_each(?))",[JSON.stringify(nodes)])).map(row=>[row.from_id,row.to_film_id]));
   const next=[];
   for(const walker of walkers){
    const target=redirects.get(walker.at);
    if(!target)survivors.set(walker.id,walker.at);
    else if(hop===REDIRECT_HOPS||walker.seen.has(target)){/* too long or a cycle: unresolved */}
    else{walker.at=target;walker.seen.add(target);next.push(walker);}
   }
   walkers=next;
  }
  const existing=new Set();
  const ends=[...new Set(survivors.values())];
  if(ends.length)for(const row of await many(db,"SELECT id FROM film WHERE id IN (SELECT value FROM json_each(?))",[JSON.stringify(ends)]))existing.add(row.id);
  const out=[],seen=new Set();let unresolved=0;
  for(const row of rows){
   const claimed=claims.get(row.lid);
   const filmId=claimed&&claimed.size===1?survivors.get([...claimed][0]):null;
   if(!filmId||!existing.has(filmId)){unresolved++;continue;}
   if(seen.has(filmId))continue;
   seen.add(filmId);out.push({filmId,dueAt:row.due});
  }
  const last=rows[rows.length-1];
  const materialized=summary.baseline==='installed'&&!summary.pendingHandoff&&!summary.sourceAhead; // a MISSING baseline is not proof that nothing is waiting to be recorded
  return {ok:true,present:true,films:out,complete:!after&&!more&&unresolved===0&&materialized,unresolved,materialized,capture:summary.capture,next:more&&last?{due:last.due,snapshotId:last.snapshot_id,kind:last.kind,lid:last.lid}:null};
 }catch{return {ok:false,reason:'unavailable'};}
}

// A receipt is recorded due now: the same chunk settles it without a deliberate wait. Settlement reschedules an unresolved one with its own due time.
const PENDING_RECEIPT_DUE_MS=0;
const KEY_BUDGET=25;
// The next snapshot version is one seek on the unique version index. A version that is not a pending handoff is confirmed in that one read and the cursor moves past it; the seek does not filter by scanning every later version.
const NEXT_SNAPSHOT="SELECT snapshot_id AS snapshot_id, version AS version FROM watchlist_snapshot WHERE version>? ORDER BY version LIMIT 1";
const EFFECT_PENDING="SELECT 1 AS n FROM watchlist_effect WHERE snapshot_id=? AND effect='discovery_handoff' AND status='pending'";
// One seek on the change primary key, strictly after the last key this call has confirmed. Existing receipts are included: a key that already has a receipt is confirmed and the cursor moves past it, and a key that has none is recorded. A later receipt never hides an earlier key, because the scan has not passed that key yet.
export const UNACKNOWLEDGED_PAGE="SELECT c.kind AS kind, c.lid AS lid FROM watchlist_change c WHERE c.snapshot_id=? AND (c.kind, c.lid)>(?, ?) ORDER BY c.kind, c.lid LIMIT ?";
const HAS_RECEIPT="SELECT 1 AS n FROM watchlist_discovery_ack WHERE snapshot_id=? AND kind=? AND lid=? AND watchlist_version=?";

// The current lawful Discovery owner records one pending receipt per captured change that has none. Bounded, oldest version first, idempotent: a change that already has a receipt is not read again.
// A refused or conflicting write stops the batch and is reported; it never throws and never settles anything.
export async function recordPendingReceipts(source,{leaseId,programmeGeneration,clock=Date.now,limit=25,afterVersion=null,afterKind='',afterLid='',shouldStop=()=>false}={}){
 source=withAckSchemaScope(source);
 const db=database(source);
 const schema=await readAckSchema(source);
 if(!schema.ok)return schema;
 if(!schema.present)return {ok:true,outcome:'absent',recorded:0,resumeAfter:null};
 if(typeof leaseId!=='string'||!leaseId||typeof programmeGeneration!=='string'||!programmeGeneration)return {ok:false,reason:'shape'};
 const stop=typeof shouldStop==='function'?shouldStop:()=>false;
 let wake;
 try{
  wake=await one(db,"SELECT mode FROM watchlist_discovery_wake WHERE id=1");
  if(wake?.mode!=='capture')return {ok:true,outcome:'off',recorded:0,resumeAfter:null};
  const mark=await one(db,'SELECT version FROM watchlist_discovery_watermark WHERE id=1');
  if(!mark)return {ok:false,reason:'uninstalled'};
  const cap=Math.max(1,Math.min(100,Number(limit)||25));
  let cursor={version:Number.isInteger(afterVersion)?afterVersion:Number(mark.version),kind:typeof afterKind==='string'?afterKind:'',lid:typeof afterLid==='string'?afterLid:''};
  let resume={...cursor};
  let recorded=0,examined=0,finished=false;
  while(recorded<cap&&examined<KEY_BUDGET&&!stop()){
   const floor=cursor.kind||cursor.lid?cursor.version-1:cursor.version;
   const head=await one(db,NEXT_SNAPSHOT,[floor]);
   if(!head){finished=true;break;}
   const version=Number(head.version);
   const pending=await one(db,EFFECT_PENDING,[head.snapshot_id]);
   if(!pending){cursor={version,kind:'',lid:''};resume={...cursor};examined++;continue;}
   const keyKind=cursor.version===version?cursor.kind:'';
   const keyLid=cursor.version===version?cursor.lid:'';
   const room=KEY_BUDGET-examined;
   const page=await many(db,UNACKNOWLEDGED_PAGE,[head.snapshot_id,keyKind,keyLid,room]);
   if(!page.length){cursor={version,kind:'',lid:''};resume={...cursor};examined++;continue;}
   let halted=false;
   for(const row of page){
    if(stop()||examined>=KEY_BUDGET){halted=true;break;}
    examined++;
    const have=await one(db,HAS_RECEIPT,[head.snapshot_id,row.kind,row.lid,version]);
    if(!have&&recorded>=cap){halted=true;break;}
    if(!have){
     const now=clock();
     const result=await acknowledgeChange(source,{snapshotId:head.snapshot_id,kind:row.kind,lid:row.lid,version,state:'pending',dueAt:iso(now+PENDING_RECEIPT_DUE_MS),programmeGeneration,reason:'pending'},{leaseId,now});
     if(!result.ok)return {ok:false,reason:result.reason,recorded,resumeAfter:resume};
     recorded++;
    }
    cursor={version,kind:row.kind,lid:row.lid};
    resume={...cursor};
   }
   if(halted||stop())break;
   if(page.length<room){cursor={version,kind:'',lid:''};resume={...cursor};}
  }
  const more=!finished&&await one(db,NEXT_SNAPSHOT,[cursor.kind||cursor.lid?cursor.version-1:cursor.version]);
  return {ok:true,outcome:recorded?'recorded':'none',recorded,resumeAfter:more?resume:null};
 }catch{return {ok:false,reason:'unavailable'};}
}

// The Watchlist-side post-close step, called by the existing fast, hourly, direct and Sync-close wake path. It advances the contiguous watermark one version at a time while the next
// version is closed and fully receipted. It does not touch the Discovery fence, the lease or the closed slot, and a version that is not ready is a wait, not a failure.
export async function advanceHandoff(source,{now=Date.now(),max=5}={}){
 const db=database(source);
 let epoch;
 try{epoch=Number((await one(db,"SELECT epoch FROM letterboxd_sync_mode WHERE id=1 AND mode='cloudflare'"))?.epoch);}catch{return {ok:false,reason:'unavailable'};}
 if(!Number.isInteger(epoch))return {ok:true,outcome:'no_writer',advanced:0};
 let advanced=0,last={ok:true,outcome:'idle'};
 for(let i=0;i<max;i++){
  last=await reconcileHandoff(source,{now,epoch});
  if(!last.ok||last.outcome!=='advanced')break;
  advanced++;
 }
 return {...last,advanced};
}
