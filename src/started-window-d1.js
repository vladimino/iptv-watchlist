// AIR-720 S-started operator slice: the guarded, exactly-read-back hold and release of Started writes at `d1` for the C2 window (E4 plan, control row 10). Offline library; the switch operator calls it.
// Facts it relies on (migrations/0029, src/started-d1.js): `started_authority(id=1, mode, generation, writes)` and `started_cas(id=1, ok CHECK ok=1)`. The runtime refuses every write and replay when writes!='open'.
// WHAT IT PROVES AND WHAT IT DOES NOT. One guarded batch flips `open` <-> `held` only when the row is exactly `d1`, the expected generation and the expected prior `writes`; `changes()` is asserted through
// `started_cas`, so a false precondition aborts the whole batch with nothing written. The result is always an exact readback of the row. A lost reply is reconciled by that readback: a row already in the
// target state is reported `applied` with `lostReply:true` and `authorship:'unproven'`, because the row carries no window identity (the generation changes only at the cutover, and a schema change is not authorized
// here): a second operator or an earlier hold/release pair that left the same state is indistinguishable from this attempt. The E4 plan therefore requires the single-operator rule and treats an unproven authorship
// as the observed state, never as proof that this invocation committed. Prior owed `lastEvent` witnesses are NOT drained by a hold: the hold stops new marks and replays; the owed Started witnesses are counted
// by `readOwedCensus` (src/events-owed-census.js) and are reported, never assumed zero, by the operator.
const ISO_OK=/^\d{1,15}$/;
const err=(code,detail)=>Object.assign(new Error(code),{code,...(detail?{detail}:{})});
const ACTIONS=Object.freeze({hold:{from:'open',to:'held'},release:{from:'held',to:'open'}});
export async function readStartedAuthority(env){
 let row;
 try{row=await env.DB.prepare('SELECT mode,generation,writes FROM started_authority WHERE id=1').bind().first();}
 catch{throw err('started_authority_unreadable');}
 if(!row)throw err('started_authority_absent');
 const generation=Number(row.generation);
 if(!['r2','d1'].includes(row.mode)||!Number.isSafeInteger(generation)||generation<0||!['open','held'].includes(row.writes))throw err('started_authority_invalid');
 return {mode:row.mode,generation,writes:row.writes};
}
export async function setStartedWrites(env,{action,generation}={}){
 const spec=Object.prototype.hasOwnProperty.call(ACTIONS,action)?ACTIONS[action]:null;
 if(!spec)throw err('started_invalid_action');
 if(!ISO_OK.test(String(generation)))throw err('started_invalid_generation');
 const expected=Number(generation);
 const before=await readStartedAuthority(env);
 if(before.mode!=='d1'||before.generation!==expected)throw err('started_marker_mismatch',{mode:before.mode,generation:before.generation,expected:{mode:'d1',generation:expected}});
 if(before.writes!==spec.from)throw err('started_state_mismatch',{writes:before.writes,expected:spec.from});
 const statements=[
  env.DB.prepare("UPDATE started_authority SET writes=? WHERE id=1 AND mode='d1' AND writes=? AND generation=?").bind(spec.to,spec.from,expected),
  env.DB.prepare('UPDATE started_cas SET ok=changes() WHERE id=1').bind()
 ];
 const confirmed=snap=>snap.mode==='d1'&&snap.generation===expected&&snap.writes===spec.to;
 try{await env.DB.batch(statements);}
 catch(error){
  let after=null;
  try{after=await readStartedAuthority(env);}catch{after=null;}
  if(after&&confirmed(after))return {action,applied:true,lostReply:true,authorship:'unproven',...after};
  if(after&&after.writes===spec.from)throw err('started_refused','condition_false');
  throw err('started_unavailable',after?'state_moved':'unconfirmed');
 }
 let after;
 try{after=await readStartedAuthority(env);}catch{throw err('started_unavailable','not_read_back');}
 if(!confirmed(after))throw err('started_unavailable','not_read_back');
 return {action,applied:true,lostReply:false,authorship:'committed',...after};
}
