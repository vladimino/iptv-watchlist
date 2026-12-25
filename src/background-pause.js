// AIR-1157 (ADR 0303): the owner's pause of background work. One row per paused process plus the row `all` («Остановить всё фоновое»), table `background_pause` (migration 0110).
// A check is one read of at most two rows by primary key. No table (0110 not applied) or no database: nothing is held, the Worker behaves as before. A read that FAILS: held
// (`unreadable`), so no background work starts while the owner's choice is unknown (a running instance: see parkWhileHeld). Monitoring and its alerts never ask.
export const BACKGROUND_PAUSE_PROCESSES=Object.freeze(['epg','discovery','letterboxd','people','producer','posters','predictions','notifications']);
export const BACKGROUND_PAUSE_ALL='all';
export const BACKGROUND_PARK_MS=15*60000;
export const BACKGROUND_PARK_LIMIT=400;
const tableAbsent=error=>/no such table: (?:main\.)?background_pause/i.test(String(error?.cause?.message||error?.message||error));
// -> null (not held) | 'all' | 'process' | 'unreadable'. `process` may be a name without its own row ('enrichment', 'housekeeping'): then only `all` holds it.
export async function backgroundHeld(env,process){
 if(typeof env?.DB?.prepare!=='function')return null;
 try{
  const rows=(await env.DB.prepare('SELECT process,paused FROM background_pause WHERE process IN (?,?)').bind(BACKGROUND_PAUSE_ALL,process).all()).results||[];
  const paused=rows.filter(row=>Number(row.paused)===1);
  return paused.some(row=>row.process===BACKGROUND_PAUSE_ALL)?'all':paused.length?'process':null;
 }catch(error){
  if(tableAbsent(error))return null;
  try{console.warn(JSON.stringify({event:'background_pause_unreadable',process}));}catch{/* a log line never changes the decision */}
  return 'unreadable';
 }
}
// The check of a RUNNING instance: only a pause that was READ holds it. A failed read lets it go on to its own step, whose database retry handles the failure.
export async function backgroundPaused(env,process){
 const held=await backgroundHeld(env,process);
 return held==='unreadable'?null:held;
}
// A Workflow step boundary: sleeps while the process is held and then lets the instance continue where it was, so no work is lost and no retry budget is spent. When nothing is held it
// adds no step. `parks` is one counter per instance (sleep names must be unique). false: still held after BACKGROUND_PARK_LIMIT sleeps (or a step that cannot sleep); the caller ends
// the instance and the domain's own reconcile starts it again after the resume. Only a READ pause parks a running instance: when the first read fails, the instance goes on and its
// own steps handle the database failure (their retries stay as they were). Once parked, a failed read keeps it parked.
export async function parkWhileHeld(env,process,step,parks){
 let held=await backgroundHeld(env,process);
 if(held==='unreadable')return true;
 while(held){
  if(typeof step?.sleep!=='function'||parks.count>=BACKGROUND_PARK_LIMIT)return false;
  await step.sleep('background-pause-'+(parks.count++),BACKGROUND_PARK_MS);
  held=await backgroundHeld(env,process);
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
