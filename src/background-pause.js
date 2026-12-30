// AIR-1157 (ADR 0303): the owner's pause of background work. One row per paused process plus the row `all` («Остановить всё фоновое»), table `background_pause` (migration 0110).
// A check is one read of at most two rows by primary key. No table (0110 not applied) or no database: nothing is held, the Worker behaves as before. A read that FAILS: held
// (`unreadable`), so no background work starts while the owner's choice is unknown (a running instance: see parkWhileHeld). Monitoring and its alerts never ask.
export const BACKGROUND_PAUSE_PROCESSES=Object.freeze(['epg','discovery','letterboxd','people','producer','predictions','notifications']);
export const BACKGROUND_PAUSE_ALL='all';
export const BACKGROUND_PARK_MS=15*60000;
export const BACKGROUND_PARK_LIMIT=400;
// AIR-1306: a single overloaded read must not hold an hourly step for a whole hour, so the read is repeated before it counts as failed.
export const BACKGROUND_PAUSE_RETRY_MS=Object.freeze([300,1500]);
const tableAbsent=error=>/no such table: (?:main\.)?background_pause/i.test(String(error?.cause?.message||error?.message||error));
// -> null (not held) | 'all' | 'process' | 'unreadable'. `process` may be a name without its own row ('enrichment', 'housekeeping'): then only `all` holds it.
// ADR 0307: the owner's own run passes a pause that was set BEFORE the press: `ownerAt` (the press itself) or `instanceId` (a Workflow instance with a stored permit).
// A pause set after the press holds it again.
export async function backgroundHeld(env,process,{ownerAt=null,instanceId=null}={}){
 if(typeof env?.DB?.prepare!=='function')return null;
 try{
  const rows=await pauseRows(env,process);
  let paused=rows.filter(row=>Number(row.paused)===1);
  const at=paused.length?ownerAt||(instanceId?await permitAt(env,process,instanceId):null):null;
  if(at)paused=paused.filter(row=>!(Date.parse(row.changed_at)<=Date.parse(at)));
  return paused.some(row=>row.process===BACKGROUND_PAUSE_ALL)?'all':paused.length?'process':null;
 }catch(error){
  if(tableAbsent(error))return null;
  try{console.warn(JSON.stringify({event:'background_pause_unreadable',process,...(typeof readRefusalCauseClass==='function'?{class:readRefusalCauseClass({cause:error})}:{})}));}catch{/* a log line never changes the decision */}
  return 'unreadable';
 }
}
async function pauseRows(env,process){
 for(let attempt=0;;attempt++){
  try{return (await env.DB.prepare('SELECT process,paused,changed_at FROM background_pause WHERE process IN (?,?)').bind(BACKGROUND_PAUSE_ALL,process).all()).results||[];}
  catch(error){
   if(tableAbsent(error)||attempt>=BACKGROUND_PAUSE_RETRY_MS.length)throw error;
   await new Promise(resolve=>setTimeout(resolve,BACKGROUND_PAUSE_RETRY_MS[attempt]));
  }
 }
}
// ---- the permit of the owner's run: one `projection_run` row per permitted instance, `started_at` = the press (no migration) ----
const permitKey=(process,instanceId)=>'owner_permit:'+process+':'+instanceId;
async function permitAt(env,process,instanceId){
 try{return (await env.DB.prepare('SELECT started_at FROM projection_run WHERE projection=?').bind(permitKey(process,instanceId)).first())?.started_at||null;}
 catch{return null;/* no proof of a permit: the pause holds */}
}
// The env of an owner's run: every instance of `process` that it creates, or (from the button, `at`) finds or wakes, is permitted before the call reaches the platform.
// `parent`: inside a running instance, its successor inherits the parent's permit; without one nothing is written.
export function ownerRunEnv(env,binding,process,{at=null,parent=null}={}){
 const target=env?.[binding];
 if((!at&&!parent)||typeof target?.create!=='function')return env;
 const permit=async instanceId=>{
  try{
   const when=at||await permitAt(env,process,parent);
   if(when)await env.DB.prepare('INSERT INTO projection_run (projection,started_at) VALUES (?,?) ON CONFLICT(projection) DO UPDATE SET started_at=excluded.started_at').bind(permitKey(process,instanceId),when).run();
  }catch{/* without the permit the instance stays held */}
 };
 const marked={
  create:async options=>{await permit(options?.id);return target.create(options);},
  get:async id=>{if(at)await permit(id);return target.get(id);},
 };
 // every other binding is read from the env as it is now, never copied
 return new Proxy(env,{get:(object,key)=>key===binding?marked:object[key]});
}
// The check of a RUNNING instance: only a pause that was READ holds it. A failed read lets it go on to its own step, whose database retry handles the failure.
export async function backgroundPaused(env,process,options){
 const held=await backgroundHeld(env,process,options);
 return held==='unreadable'?null:held;
}
// A Workflow step boundary: sleeps while the process is held and then lets the instance continue where it was, so no work is lost and no retry budget is spent. When nothing is held it
// adds no step. `parks` is one counter per instance (sleep names must be unique). false: still held after BACKGROUND_PARK_LIMIT sleeps (or a step that cannot sleep); the caller ends
// the instance and the domain's own reconcile starts it again after the resume. Only a READ pause parks a running instance: when the first read fails, the instance goes on and its
// own steps handle the database failure (their retries stay as they were). Once parked, a failed read keeps it parked.
export async function parkWhileHeld(env,process,step,parks,options){
 let held=await backgroundHeld(env,process,options);
 if(held==='unreadable')return true;
 while(held){
  if(typeof step?.sleep!=='function'||parks.count>=BACKGROUND_PARK_LIMIT)return false;
  await step.sleep('background-pause-'+(parks.count++),BACKGROUND_PARK_MS);
  held=await backgroundHeld(env,process,options);
 }
 return true;
}
// The admin read: every stored row. `available:false` while the table does not exist.
export async function readBackgroundPause(env){
 if(typeof env?.DB?.prepare!=='function')return {available:false,reason:'no_database',rows:{}};
 try{
  const rows=(await env.DB.prepare('SELECT process,paused,revision,changed_at FROM background_pause').all()).results||[];
  return {available:true,rows:Object.fromEntries(rows.map(row=>[row.process,{paused:Number(row.paused)===1,revision:Number(row.revision),changedAt:row.changed_at}]))};
 }catch(error){
  if(tableAbsent(error))return {available:false,reason:'schema_missing',rows:{}};
  throw error;
 }
}
// Idempotent: the same command twice leaves the same state.
export async function setBackgroundPause(env,{process,paused,by,at}){
 await env.DB.prepare('INSERT INTO background_pause (process,paused,revision,changed_at,changed_by) VALUES (?,?,1,?,?) ON CONFLICT(process) DO UPDATE SET paused=excluded.paused,revision=background_pause.revision+1,changed_at=excluded.changed_at,changed_by=excluded.changed_by')
  .bind(process,paused?1:0,at,String(by).slice(0,200)).run();
}
