// ADR 0232, AIR-697. The acknowledgement and the contiguous watermark. Dormant: nothing in the Worker imports this module.
// A deploy does not apply migration 0059 and does not set capture. Below schema 59 every call reports the contract absent and writes nothing.

const GUARD=expression=>'INSERT INTO watchlist_cas (id, ok) SELECT 1, '+expression+' WHERE 1 ON CONFLICT(id) DO UPDATE SET ok=excluded.ok';
const DISCOVERY_GUARD=expression=>'INSERT INTO discovery_cas (id, ok) SELECT 1, '+expression+' WHERE 1 ON CONFLICT(id) DO UPDATE SET ok=excluded.ok';
const OBJECTS=['watchlist_discovery_ack','watchlist_discovery_watermark','watchlist_discovery_ack_forward','watchlist_discovery_watermark_forward'];
const TERMINAL="state IN ('settled','cancelled','failed')";

const database=source=>source&&typeof source.prepare==='function'?source:(source?.DB&&typeof source.DB.prepare==='function'?source.DB:null);
const one=async(db,sql,params=[])=>db.prepare(sql).bind(...params).first();
const many=async(db,sql,params=[])=>{const out=await db.prepare(sql).bind(...params).all();return out?.results??[];};
const iso=ms=>new Date(ms).toISOString();

async function fenced(db,statements){
 if(typeof db.batch!=='function')return 'unavailable';
 try{await db.batch(statements.map(([sql,params])=>db.prepare(sql).bind(...params)));return 'ok';}
 catch(error){
  if(/CHECK constraint failed|UNIQUE constraint failed|FOREIGN KEY|watchlist_discovery_ack_regress|watchlist_discovery_watermark_leap/i.test(String(error?.message||error)))return 'conflict';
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
  return {ok:true,present:true};
 }catch{return {ok:false,reason:'unavailable'};}
}

async function openCapture(db){
 const gate=await one(db,"SELECT generation FROM watchlist_authority WHERE id=1 AND mode='d1' AND writes='open'");
 const wake=await one(db,"SELECT mode, generation FROM watchlist_discovery_wake WHERE id=1");
 const pointer=await one(db,'SELECT version FROM watchlist_current WHERE id=1');
 if(!gate||!wake||!pointer||(wake.mode!=='off'&&wake.mode!=='capture'))return null;
 return {generation:Number(gate.generation),mode:wake.mode,wakeGeneration:Number(wake.generation),version:Number(pointer.version)};
}

// Installs the watermark at the current Watchlist version. Versions below it are not replayed. Capture only.
export async function installWatermark(source,ctx={}){
 const db=database(source);
 const schema=await readAckSchema(db?source:null);
 if(!schema.ok)return schema;
 if(!schema.present)return {ok:true,outcome:'absent'};
 const open=await openCapture(db);
 if(!open)return {ok:false,reason:'unavailable'};
 if(open.mode!=='capture')return {ok:true,outcome:'off'};
 const existing=await one(db,'SELECT version FROM watchlist_discovery_watermark WHERE id=1');
 if(existing)return {ok:true,outcome:'installed',version:Number(existing.version)};
 const stamp=iso(ctx.now??Date.now());
 const outcome=await fenced(db,[
  [GUARD("(SELECT COUNT(*) FROM watchlist_authority WHERE id=1 AND mode='d1' AND writes='open' AND generation=?)=1 AND (SELECT COUNT(*) FROM watchlist_discovery_wake WHERE id=1 AND mode='capture' AND generation=?)=1 AND (SELECT COUNT(*) FROM watchlist_current WHERE id=1 AND version=?)=1 AND (SELECT COUNT(*) FROM watchlist_discovery_watermark)=0"),[open.generation,open.wakeGeneration,open.version]],
  ['INSERT INTO watchlist_discovery_watermark (id, version, updated_at) VALUES (1, ?, ?)',[open.version,stamp]],
 ]);
 if(outcome!=='ok')return {ok:false,reason:outcome==='conflict'?'conflict':'unavailable'};
 return {ok:true,outcome:'installed',version:open.version};
}

// Discovery acknowledgement of one change row. The caller supplies the Discovery fence. A pending row moves only forward.
export async function acknowledgeChange(source,{snapshotId,kind,lid,version,state,dueAt=null,programmeGeneration=null},ctx={}){
 const db=database(source);
 const schema=await readAckSchema(source);
 if(!schema.ok)return schema;
 if(!schema.present)return {ok:false,reason:'absent'};
 if(typeof snapshotId!=='string'||(kind!=='added'&&kind!=='removed')||typeof lid!=='string'||!lid||!Number.isInteger(version)||version<1)return {ok:false,reason:'shape'};
 if(!['pending','settled','cancelled','failed'].includes(state))return {ok:false,reason:'shape'};
 if(!Array.isArray(ctx.guards)||!ctx.guards.length)return {ok:false,reason:'shape'};
 const stamp=iso(ctx.now??Date.now());
 const discovery=await one(db,"SELECT generation FROM discovery_authority WHERE id=1 AND mode='d1' AND cutover='open'");
 if(!discovery||Number(ctx.discoveryGeneration)!==Number(discovery.generation))return {ok:false,reason:'closed'};
 const outcome=await fenced(db,[
  [DISCOVERY_GUARD("(SELECT COUNT(*) FROM discovery_authority WHERE id=1 AND mode='d1' AND cutover='open' AND generation=?)=1"),[Number(discovery.generation)]],
  ...ctx.guards,
  ["INSERT INTO watchlist_discovery_ack (snapshot_id, kind, lid, watchlist_version, state, due_at, programme_generation, updated_at) VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(snapshot_id, kind, lid) DO UPDATE SET state=excluded.state, due_at=excluded.due_at, programme_generation=excluded.programme_generation, updated_at=excluded.updated_at WHERE watchlist_discovery_ack.state='pending' AND excluded.state IN ('settled','cancelled','failed')",[snapshotId,kind,lid,version,state,dueAt,programmeGeneration,stamp]],
 ]);
 if(outcome!=='ok')return {ok:false,reason:outcome==='conflict'?'conflict':'unavailable'};
 return {ok:true};
}

// Watchlist-side reconcile. Marks one pending handoff done when every change of that snapshot has a terminal acknowledgement,
// or when the promotion has no change row. Then the watermark advances by one. It does not reopen a slot and does not call Discovery.
export async function reconcileHandoff(source,ctx={}){
 const db=database(source);
 const schema=await readAckSchema(source);
 if(!schema.ok)return schema;
 if(!schema.present)return {ok:true,outcome:'absent'};
 const open=await openCapture(db);
 if(!open)return {ok:false,reason:'unavailable'};
 if(open.mode!=='capture')return {ok:true,outcome:'off'};
 const watermark=await one(db,'SELECT version FROM watchlist_discovery_watermark WHERE id=1');
 if(!watermark)return {ok:false,reason:'uninstalled'};
 const version=Number(watermark.version)+1;
 const snapshot=await one(db,'SELECT snapshot_id FROM watchlist_snapshot WHERE version=?',[version]);
 if(!snapshot)return {ok:true,outcome:'idle',version:Number(watermark.version)};
 const pending=await one(db,"SELECT 1 AS n FROM watchlist_effect WHERE snapshot_id=? AND effect='discovery_handoff' AND status='pending'",[snapshot.snapshot_id]);
 if(!pending)return {ok:true,outcome:'idle',version:Number(watermark.version)};
 const missing=await one(db,"SELECT 1 AS n FROM watchlist_change c WHERE c.snapshot_id=? AND NOT EXISTS (SELECT 1 FROM watchlist_discovery_ack a WHERE a.snapshot_id=c.snapshot_id AND a.kind=c.kind AND a.lid=c.lid AND a.watchlist_version=? AND a."+TERMINAL+")",[snapshot.snapshot_id,version]);
 if(missing)return {ok:true,outcome:'waiting',version:Number(watermark.version)};
 const stamp=iso(ctx.now??Date.now());
 const outcome=await fenced(db,[
  [GUARD("(SELECT COUNT(*) FROM watchlist_authority WHERE id=1 AND mode='d1' AND writes='open' AND generation=?)=1 AND (SELECT COUNT(*) FROM watchlist_discovery_wake WHERE id=1 AND mode='capture' AND generation=?)=1 AND (SELECT version FROM watchlist_discovery_watermark WHERE id=1)=?"),[open.generation,open.wakeGeneration,Number(watermark.version)]],
  ["UPDATE watchlist_effect SET status='done', receipt='discovery-ack', attempts=attempts+1, done_at=? WHERE snapshot_id=? AND effect='discovery_handoff' AND status='pending'",[stamp,snapshot.snapshot_id]],
  ['UPDATE watchlist_discovery_watermark SET version=version+1, updated_at=? WHERE id=1 AND version=?',[stamp,Number(watermark.version)]],
 ]);
 if(outcome!=='ok')return {ok:false,reason:outcome==='conflict'?'conflict':'unavailable'};
 return {ok:true,outcome:'advanced',version};
}
