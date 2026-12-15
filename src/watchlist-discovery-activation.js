// AIR-743 activation envelope. Offline until a separate owner GO. The only activation write is one call of installWatermark.
// The approved pins are the values that call binds into its batch. A lost response is read back once and never retried.
import {installWatermark} from './watchlist-discovery-ack.js';

const database=source=>source&&typeof source.prepare==='function'?source:(source?.DB&&typeof source.DB.prepare==='function'?source.DB:null);
const one=async(db,sql,params=[])=>db.prepare(sql).bind(...params).first();

export const ACTIVATION_PINS=['schema','authorityGeneration','wakeMode','wakeGeneration','pointerVersion','epoch','watermarkRows','handoffRows','ackRows'];

export async function readActivationPins(source){
 const db=database(source);
 if(!db)return {ok:false,reason:'unavailable'};
 try{
  const schema=await one(db,'SELECT version FROM schema_contract WHERE id=1');
  const authority=await one(db,"SELECT generation FROM watchlist_authority WHERE id=1 AND mode='d1' AND writes='open'");
  const wake=await one(db,'SELECT mode, generation FROM watchlist_discovery_wake WHERE id=1');
  const pointer=await one(db,'SELECT version FROM watchlist_current WHERE id=1');
  const watermark=await one(db,'SELECT version FROM watchlist_discovery_watermark WHERE id=1');
  const handoff=await one(db,"SELECT COUNT(*) AS n FROM watchlist_effect WHERE effect='discovery_handoff'");
  const ack=await one(db,'SELECT COUNT(*) AS n FROM watchlist_discovery_ack');
  const sync=await one(db,"SELECT epoch FROM letterboxd_sync_mode WHERE id=1 AND mode='cloudflare'");
  if(!schema||!wake||!pointer||!handoff||!ack)return {ok:false,reason:'unavailable'};
  return {
   ok:true,
   schema:Number(schema.version),
   authorityGeneration:authority?Number(authority.generation):null,
   wakeMode:wake.mode,
   wakeGeneration:Number(wake.generation),
   pointerVersion:Number(pointer.version),
   epoch:sync?Number(sync.epoch):null,
   watermarkRows:watermark?1:0,
   watermarkVersion:watermark?Number(watermark.version):null,
   handoffRows:Number(handoff.n),
   ackRows:Number(ack.n),
  };
 }catch{return {ok:false,reason:'unavailable'};}
}

export function pinsMatch(pins,expect){
 return !!pins?.ok&&!!expect&&ACTIVATION_PINS.every(key=>pins[key]===expect[key]);
}

// A proven own commit: this batch's response proved every statement, and the readback is a capture that started at the approved pointer. Later promotions may add handoffs and receipts and may move the watermark forward; they do not undo the commit. An uncertain response plus a capture that a competing call could have written is unknown, not proof that this call landed.
export function activationVerdict(write,readback,expect){
 const readable=!!readback?.ok&&readback.malformed!==true;
 const own=readable&&readback.wakeMode==='capture'&&readback.wakeGeneration===expect.wakeGeneration+1&&readback.watermarkRows===1&&Number.isInteger(readback.watermarkVersion)&&readback.watermarkVersion>=expect.pointerVersion&&readback.watermarkVersion<=readback.pointerVersion;
 const resting=readable&&readback.wakeMode==='off'&&readback.wakeGeneration===expect.wakeGeneration&&readback.watermarkRows===0&&readback.watermarkVersion===null;
 if(!readable)return {status:'unknown',retry:false,attribution:'unreadable'};
 if(write?.reason==='uncertain'||write?.uncertain){
  if(resting)return {status:'not_landed',retry:false,attribution:'unchanged'};
  return {status:'unknown',retry:false,attribution:own?'compatible_unattributed':'unreadable'};
 }
 if(write?.outcome==='installed'&&write.committed===true&&own)return {status:'landed',retry:false,attribution:'this_batch'};
 if(write?.outcome==='already_installed')return {status:'already_installed',retry:false,attribution:'earlier'};
 if(write?.reason==='conflict'||write?.reason==='pin_mismatch'||write?.reason==='captured'||write?.reason==='confirm'||write?.reason==='not_inert')return {status:'rejected',retry:false,attribution:'none'};
 return {status:'unknown',retry:false,attribution:'unreadable'};
}

// One fenced activation. `beforeBatch`, when set, runs after the pin read and before the batch, so a test can move a pin in that gap.
export async function activateOnce(source,{expect,confirmGo=false,now=Date.now(),beforeRead=null,beforeBatch=null}={}){
 if(confirmGo!==true)return {ok:false,reason:'confirm',status:'rejected',retry:false};
 const pins=await readActivationPins(source);
 if(!pins.ok)return {...pins,status:'unknown',retry:false};
 if(!pinsMatch(pins,expect))return {ok:false,reason:'pin_mismatch',status:'rejected',retry:false};
 if(pins.wakeMode!=='off'||pins.watermarkRows!==0||pins.handoffRows!==0||pins.ackRows!==0||pins.epoch===null||pins.authorityGeneration===null)return {ok:false,reason:'not_inert',status:'rejected',retry:false};
 if(typeof beforeRead==='function')await beforeRead();
 let write;
 try{write=await installWatermark(source,{now,epoch:expect.epoch,expect,beforeBatch});}
 catch{write={ok:false,reason:'uncertain',uncertain:true};}
 const readback=await readActivationPins(source);
 const verdict=activationVerdict(write,readback,expect);
 const writes=verdict.status==='landed'?true:verdict.status==='not_landed'||verdict.status==='rejected'?false:null;
 return {ok:verdict.status==='landed',reason:write.reason??null,outcome:write.outcome??null,version:write.version??null,writes,...verdict};
}
