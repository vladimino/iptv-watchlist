// ADR 0232, AIR-697. Durable occurrence receipts and the contiguous watermark. Dormant: the Worker does not import this module.
// A deploy does not apply migration 0059 and does not set capture. Below schema 59 every call reports the contract absent and writes nothing.

const GUARD=expression=>'INSERT INTO watchlist_cas (id, ok) SELECT 1, '+expression+' WHERE 1 ON CONFLICT(id) DO UPDATE SET ok=excluded.ok';
const DISCOVERY_FENCE="UPDATE discovery_authority SET generation=generation+1 WHERE id=1 AND mode='d1' AND cutover='open' AND generation=? AND EXISTS (SELECT 1 FROM discovery_lease WHERE id=1 AND lease_id=? AND expires_at>? AND programme_run_id=?)";
const OBJECTS=['watchlist_discovery_ack','watchlist_discovery_ack_forward','watchlist_discovery_ack_no_delete','watchlist_discovery_watermark','watchlist_discovery_watermark_forward','watchlist_discovery_watermark_no_delete'];
const HAS_ACK='EXISTS (SELECT 1 FROM watchlist_discovery_ack a WHERE a.snapshot_id=c.snapshot_id AND a.kind=c.kind AND a.lid=c.lid AND a.watchlist_version=s.version)';

const database=source=>source&&typeof source.prepare==='function'?source:(source?.DB&&typeof source.DB.prepare==='function'?source.DB:null);
const one=async(db,sql,params=[])=>db.prepare(sql).bind(...params).first();
const many=async(db,sql,params=[])=>{const out=await db.prepare(sql).bind(...params).all();return out?.results??[];};
const iso=ms=>new Date(ms).toISOString();

async function fenced(db,statements){
 if(typeof db.batch!=='function')return 'unavailable';
 try{await db.batch(statements.map(([sql,params])=>db.prepare(sql).bind(...params)));return 'ok';}
 catch(error){
  if(/CHECK constraint failed|UNIQUE constraint failed|FOREIGN KEY|watchlist_discovery_ack_regress|watchlist_discovery_watermark_leap|watchlist_discovery_wake_regress/i.test(String(error?.message||error)))return 'conflict';
  return 'unavailable';
 }
}

export async function readAckSchema(source){
 const db=database(source);
 if(!db)return {ok:false,reason:'unavailable'};
 try{
  const version=Number((await one(db,'SELECT version FROM schema_contract WHERE id=1'))?.version);
  const names=await many(db,"SELECT name FROM sqlite_master WHERE name IN ("+OBJECTS.map(()=>'?').join(',')+")",OBJECTS);
  if(!Number.isInteger(version))return {ok:false,reason:'unavailable'};
  if(version<59)return names.length?{ok:false,reason:'malformed'}:{ok:true,present:false};
  if(names.length!==OBJECTS.length)return {ok:false,reason:'malformed'};
  const wake=await one(db,"SELECT mode, generation FROM watchlist_discovery_wake WHERE id=1");
  const marks=Number((await one(db,'SELECT COUNT(*) AS n FROM watchlist_discovery_watermark'))?.n);
  if(!wake||(wake.mode!=='off'&&wake.mode!=='capture')||!Number.isInteger(Number(wake.generation))||marks>1)return {ok:false,reason:'malformed'};
  return {ok:true,present:true};
 }catch{return {ok:false,reason:'unavailable'};}
}

async function writerEpoch(db){
 const row=await one(db,"SELECT epoch FROM letterboxd_sync_mode WHERE id=1 AND mode='cloudflare'");
 if(!row){
  const any=await one(db,'SELECT COUNT(*) AS n FROM letterboxd_sync_mode');
  if(!any||Number(any.n)!==0)return null;
  return 0;
 }
 return Number(row.epoch);
}

async function openWatchlist(db){
 const gate=await one(db,"SELECT generation, writes FROM watchlist_authority WHERE id=1 AND mode='d1'");
 const wake=await one(db,"SELECT mode, generation FROM watchlist_discovery_wake WHERE id=1");
 const pointer=await one(db,'SELECT version FROM watchlist_current WHERE id=1');
 if(!gate||!wake||!pointer)return {ok:false,reason:'unavailable'};
 if(gate.writes==='held')return {ok:false,reason:'held'};
 if(gate.writes!=='open'||(wake.mode!=='off'&&wake.mode!=='capture'))return {ok:false,reason:'unavailable'};
 const epoch=await writerEpoch(db);
 if(epoch===null)return {ok:false,reason:'unavailable'};
 return {ok:true,generation:Number(gate.generation),mode:wake.mode,wakeGeneration:Number(wake.generation),version:Number(pointer.version),epoch};
}

const EPOCH="((?=0 AND (SELECT COUNT(*) FROM letterboxd_sync_mode)=0) OR (SELECT COUNT(*) FROM letterboxd_sync_mode WHERE id=1 AND mode='cloudflare' AND epoch=?)=1)";

// Opens capture and installs the watermark at the current version in one batch. A promotion that already happened under capture is not baselined over.
export async function installWatermark(source,ctx={}){
 const db=database(source);
 const schema=await readAckSchema(source);
 if(!schema.ok)return schema;
 if(!schema.present)return {ok:true,outcome:'absent'};
 const open=await openWatchlist(db);
 if(!open.ok)return open;
 const existing=await one(db,'SELECT version FROM watchlist_discovery_watermark WHERE id=1');
 if(existing)return {ok:true,outcome:'installed',version:Number(existing.version)};
 const captured=await one(db,"SELECT 1 AS n FROM watchlist_effect WHERE effect='discovery_handoff'");
 if(open.mode==='capture'||captured)return {ok:false,reason:'captured'};
 const stamp=iso(ctx.now??Date.now());
 const outcome=await fenced(db,[
  [GUARD("(SELECT COUNT(*) FROM watchlist_authority WHERE id=1 AND mode='d1' AND writes='open' AND generation=?)=1 AND (SELECT COUNT(*) FROM watchlist_discovery_wake WHERE id=1 AND mode='off' AND generation=?)=1 AND (SELECT COUNT(*) FROM watchlist_current WHERE id=1 AND version=?)=1 AND (SELECT COUNT(*) FROM watchlist_discovery_watermark)=0 AND (SELECT COUNT(*) FROM watchlist_effect WHERE effect='discovery_handoff')=0 AND "+EPOCH),[open.generation,open.wakeGeneration,open.version,open.epoch,open.epoch]],
  ["UPDATE watchlist_discovery_wake SET mode='capture', generation=generation+1, updated_at=? WHERE id=1 AND mode='off'",[stamp]],
  ['INSERT INTO watchlist_discovery_watermark (id, version, updated_at) VALUES (1, ?, ?)',[open.version,stamp]],
 ]);
 if(outcome!=='ok')return {ok:false,reason:outcome==='conflict'?'conflict':'unavailable'};
 return {ok:true,outcome:'installed',version:open.version};
}

// One exact change becomes a durable receipt. Pending is a receipt. Settlement and a due re-pin both require the identity and programme pin the row already stores.
export async function acknowledgeChange(source,{snapshotId,kind,lid,version,state,dueAt=null,programmeGeneration,identity,expectedIdentity=null,expectedProgramme=null,reason=null,breach=null},ctx={}){
 const db=database(source);
 const schema=await readAckSchema(source);
 if(!schema.ok)return schema;
 if(!schema.present)return {ok:false,reason:'absent'};
 if(typeof snapshotId!=='string'||(kind!=='added'&&kind!=='removed')||typeof lid!=='string'||!lid||!Number.isInteger(version)||version<1)return {ok:false,reason:'shape'};
 if(!['pending','settled','cancelled','failed'].includes(state)||typeof identity!=='string'||!identity||typeof programmeGeneration!=='string'||!programmeGeneration)return {ok:false,reason:'shape'};
 if(state==='pending'&&(typeof dueAt!=='string'||dueAt.length!==24))return {ok:false,reason:'shape'};
 if(state==='failed'&&(typeof reason!=='string'||!reason))return {ok:false,reason:'shape'};
 if(typeof ctx.leaseId!=='string'||!ctx.leaseId)return {ok:false,reason:'shape'};
 const now=ctx.now??Date.now();
 const discovery=await one(db,"SELECT generation FROM discovery_authority WHERE id=1 AND mode='d1' AND cutover='open'");
 const lease=await one(db,'SELECT lease_id, expires_at, programme_run_id FROM discovery_lease WHERE id=1');
 if(!discovery||!lease||lease.lease_id!==ctx.leaseId||Number(lease.expires_at)<=now||lease.programme_run_id!==programmeGeneration)return {ok:false,reason:'closed'};
 const stamp=iso(now);
 const outcome=await fenced(db,[
  [DISCOVERY_FENCE,[Number(discovery.generation),ctx.leaseId,now,programmeGeneration]],
  ["INSERT INTO watchlist_discovery_ack (snapshot_id, kind, lid, watchlist_version, slot_key, committed_at, closed_at, slot_status, identity, programme_generation, state, due_at, reason, breach, updated_at) SELECT c.snapshot_id, c.kind, c.lid, s.version, s.slot_key, s.committed_at, slot.closed_at, COALESCE(slot.status,'unclosed'), ?, ?, ?, ?, ?, ?, ? FROM watchlist_change c JOIN watchlist_snapshot s ON s.snapshot_id=c.snapshot_id AND s.version=? LEFT JOIN letterboxd_slot slot ON slot.slot_key=s.slot_key WHERE c.snapshot_id=? AND c.kind=? AND c.lid=? ON CONFLICT(snapshot_id, kind, lid) DO UPDATE SET state=excluded.state, due_at=excluded.due_at, programme_generation=excluded.programme_generation, reason=excluded.reason, breach=excluded.breach, updated_at=excluded.updated_at WHERE watchlist_discovery_ack.state='pending' AND watchlist_discovery_ack.identity=? AND watchlist_discovery_ack.programme_generation=?",[identity,programmeGeneration,state,dueAt,reason,breach,stamp,version,snapshotId,kind,lid,expectedIdentity,expectedProgramme]],
  ["INSERT INTO discovery_cas (id, ok) SELECT 1, (SELECT changes())=1 WHERE 1 ON CONFLICT(id) DO UPDATE SET ok=excluded.ok",[]],
 ]);
 if(outcome!=='ok')return {ok:false,reason:outcome==='conflict'?'conflict':'unavailable'};
 return {ok:true};
}

const NEXT="SELECT s.snapshot_id AS snapshot_id, e.status AS status, e.receipt AS receipt, slot.closed_at AS closed_at FROM watchlist_snapshot s LEFT JOIN watchlist_effect e ON e.snapshot_id=s.snapshot_id AND e.effect='discovery_handoff' LEFT JOIN letterboxd_slot slot ON slot.slot_key=s.slot_key WHERE s.version=?";

// Marks the next handoff done once every change has a durable receipt, including a still-pending one. A done handoff whose watermark did not move is recovered. A hole is a gap, not idle.
export async function reconcileHandoff(source,ctx={}){
 const db=database(source);
 const schema=await readAckSchema(source);
 if(!schema.ok)return schema;
 if(!schema.present)return {ok:true,outcome:'absent'};
 const open=await openWatchlist(db);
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
 if(!next.closed_at)return {ok:false,reason:'slot',version:at};
 const missing=await one(db,'SELECT 1 AS n FROM watchlist_change c JOIN watchlist_snapshot s ON s.snapshot_id=c.snapshot_id WHERE s.version=? AND NOT '+HAS_ACK,[version]);
 if(missing)return {ok:true,outcome:'waiting',version:at};
 const stamp=iso(ctx.now??Date.now());
 const pinned=GUARD("(SELECT COUNT(*) FROM watchlist_authority WHERE id=1 AND mode='d1' AND writes='open' AND generation=?)=1 AND (SELECT COUNT(*) FROM watchlist_discovery_wake WHERE id=1 AND mode='capture' AND generation=?)=1 AND (SELECT version FROM watchlist_discovery_watermark WHERE id=1)=? AND "+EPOCH+" AND (SELECT COUNT(*) FROM watchlist_snapshot s JOIN letterboxd_slot slot ON slot.slot_key=s.slot_key WHERE s.version=? AND slot.closed_at IS NOT NULL AND NOT EXISTS (SELECT 1 FROM watchlist_change c WHERE c.snapshot_id=s.snapshot_id AND NOT "+HAS_ACK+"))=1");
 const pin=[open.generation,open.wakeGeneration,at,open.epoch,open.epoch,version];
 const advance=['UPDATE watchlist_discovery_watermark SET version=version+1, updated_at=? WHERE id=1 AND version=?',[stamp,at]];
 const statements=next.status==='done'&&next.receipt
  ?[[pinned+' AND (SELECT COUNT(*) FROM watchlist_effect e JOIN watchlist_snapshot s ON s.snapshot_id=e.snapshot_id WHERE s.version=? AND e.effect=\'discovery_handoff\' AND e.status=\'done\' AND e.receipt IS NOT NULL)=1',pin.concat([version])],advance]
  :[[pinned+' AND (SELECT COUNT(*) FROM watchlist_effect e JOIN watchlist_snapshot s ON s.snapshot_id=e.snapshot_id WHERE s.version=? AND e.effect=\'discovery_handoff\' AND e.status=\'pending\')=1',pin.concat([version])],["UPDATE watchlist_effect SET status='done', receipt='discovery-ack', attempts=attempts+1, done_at=? WHERE snapshot_id=? AND effect='discovery_handoff' AND status='pending'",[stamp,next.snapshot_id]],advance];
 const outcome=await fenced(db,statements);
 if(outcome!=='ok')return {ok:false,reason:outcome==='conflict'?'conflict':'unavailable'};
 return {ok:true,outcome:'advanced',version};
}

// The indexed handoff summary the idle tick will read. This function does not schedule anything.
export async function readHandoffSummary(source){
 const db=database(source);
 const schema=await readAckSchema(source);
 if(!schema.ok)return schema;
 if(!schema.present)return {ok:true,present:false};
 try{
  const watermark=await one(db,'SELECT version FROM watchlist_discovery_watermark WHERE id=1');
  const current=await one(db,'SELECT version FROM watchlist_current WHERE id=1');
  const pendingHandoff=Number((await one(db,"SELECT COUNT(*) AS n FROM watchlist_effect WHERE effect='discovery_handoff' AND status<>'done'"))?.n);
  const pendingAck=Number((await one(db,"SELECT COUNT(*) AS n FROM watchlist_discovery_ack WHERE state='pending'"))?.n);
  const nextDue=(await one(db,"SELECT MIN(due_at) AS due FROM watchlist_discovery_ack WHERE state='pending'"))?.due??null;
  if(!current||!Number.isInteger(Number(current.version)))return {ok:false,reason:'unavailable'};
  return {ok:true,present:true,watermark:watermark?Number(watermark.version):null,current:Number(current.version),pendingHandoff,pendingAck,nextDue};
 }catch{return {ok:false,reason:'unavailable'};}
}
