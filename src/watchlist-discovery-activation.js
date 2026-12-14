// AIR-743 activation envelope. Offline until a separate owner GO. The only activation write is one call of installWatermark
// (capture off -> capture, watermark at the current pointer). This module never opens a production binding and never retries.
import {installWatermark} from './watchlist-discovery-ack.js';

const database=source=>source&&typeof source.prepare==='function'?source:(source?.DB&&typeof source.DB.prepare==='function'?source.DB:null);
const one=async(db,sql,params=[])=>db.prepare(sql).bind(...params).first();

export const ACTIVATION_PINS=['schema','wakeMode','wakeGeneration','pointerVersion','epoch','watermarkRows','handoffRows'];

// Read-only. Every pin the one activation statement re-asserts.
export async function readActivationPins(source){
 const db=database(source);
 if(!db)return {ok:false,reason:'unavailable'};
 try{
  const schema=await one(db,'SELECT version FROM schema_contract WHERE id=1');
  const wake=await one(db,'SELECT mode, generation FROM watchlist_discovery_wake WHERE id=1');
  const pointer=await one(db,'SELECT version FROM watchlist_current WHERE id=1');
  const watermark=await one(db,'SELECT COUNT(*) AS n FROM watchlist_discovery_watermark');
  const handoff=await one(db,"SELECT COUNT(*) AS n FROM watchlist_effect WHERE effect='discovery_handoff'");
  const sync=await one(db,"SELECT epoch FROM letterboxd_sync_mode WHERE id=1 AND mode='cloudflare'");
  if(!schema||!wake||!pointer||!watermark||!handoff)return {ok:false,reason:'unavailable'};
  return {
   ok:true,
   schema:Number(schema.version),
   wakeMode:wake.mode,
   wakeGeneration:Number(wake.generation),
   pointerVersion:Number(pointer.version),
   epoch:sync?Number(sync.epoch):null,
   watermarkRows:Number(watermark.n),
   handoffRows:Number(handoff.n),
  };
 }catch{return {ok:false,reason:'unavailable'};}
}

export function pinsMatch(pins,expect){
 return !!pins?.ok&&!!expect&&ACTIVATION_PINS.every(key=>pins[key]===expect[key]);
}

// One fenced activation, or a refusal that writes nothing. A second call is not made here: the caller stops on any result.
export async function activateOnce(source,{expect,confirmGo=false,now=Date.now()}={}){
 if(confirmGo!==true)return {ok:false,reason:'confirm',retry:false};
 const pins=await readActivationPins(source);
 if(!pins.ok)return {...pins,retry:false};
 if(!pinsMatch(pins,expect))return {ok:false,reason:'pin_mismatch',retry:false};
 if(pins.wakeMode!=='off'||pins.watermarkRows!==0||pins.handoffRows!==0||pins.epoch===null)return {ok:false,reason:'not_inert',retry:false};
 const out=await installWatermark(source,{now,epoch:expect.epoch});
 return {ok:out.ok===true,outcome:out.outcome??null,reason:out.reason??null,version:out.version??null,retry:false};
}
