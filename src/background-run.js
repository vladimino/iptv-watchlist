// ADR 0307: the owner's «Запустить сейчас». One press calls the SAME function the schedule calls (`ports`), once: every gate, lease, cooldown, budget and slot rule of that
// path stays. A pause (ADR 0303) holds only the schedule: the press passes it once (`ownerAt`, `ownerRunEnv`) and leaves it set. Before the run: a durable per-process claim, one `projection_run` row `owner_run:<process>` (no migration), so two presses never run the
// same path together and a repeat inside the interval is answered without running anything. The answer is a closed outcome code with a plain sentence; nothing is retried here.
export const RUN_NOW_PROCESSES=Object.freeze(['epg','discovery','letterboxd','enrichment','people','producer','posters','notifications']);
// Predictions are computed by external ChatGPT Scheduled Tasks: the server cannot start them.
export const RUN_NOW_UNAVAILABLE=Object.freeze({predictions:'external_runner'});
// a claim left by a request the runtime cancelled expires by itself
export const RUN_CLAIM_MS=2*60000;
export const POSTERS_MANUAL_BUDGET_MS=15000;
// the daily posters firing (cron `24 3 * * *`, UTC) holds the posters claim while it runs; the button stands aside before it and until it has had time to take the claim
export const SCHEDULED_CLAIM_MS=20*60000;
const POSTERS_FIRING_UTC_MS=(3*60+24)*60000,POSTERS_QUIET_BEFORE_MS=30*60000,POSTERS_QUIET_AFTER_MS=10*60000,DAY_MS=86400000;
// -> null | the end of the quiet window around the posters firing that `now` is in
export function postersFiringWindow(now){
 const firing=Math.floor((now-POSTERS_QUIET_AFTER_MS-POSTERS_FIRING_UTC_MS)/DAY_MS+1)*DAY_MS+POSTERS_FIRING_UTC_MS;
 return firing-now<=POSTERS_QUIET_BEFORE_MS?firing+POSTERS_QUIET_AFTER_MS:null;
}
export const RUN_INTERVAL_MS=Object.freeze({posters:10*60000,notifications:10*60000});
export const RUN_DEFAULT_INTERVAL_MS=60000;
export const RUN_NOW_TEXT=Object.freeze({
 started:'Запущено. Результат появится в статусе процесса.',
 done:'Проход выполнен.',
 partial:'Выполнена часть работы, остальное процесс доделает по расписанию.',
 already_running:'Уже идёт. Второй запуск не начат.',
 just_ran:'Только что запускали. Повторить можно чуть позже.',
 schedule_soon:'Скоро плановый запуск. Кнопка временно не запускает, чтобы не помешать ему.',
 already_done:'За текущий период всё уже сделано. Следующий запуск по расписанию.',
 not_due:'Ещё не время: сегодняшний запуск по расписанию впереди.',
 nothing_to_do:'Запускать нечего: новой работы нет, либо она уже идёт.',
 waiting:'Пауза источника или повтора после сбоя. Раньше срока запустить нельзя.',
 paused:'Процесс на паузе.',
 off:'Процесс выключен в настройках: запускать нечего.',
 blocked:'Процесс остановлен защитой и ждёт разбора. Кнопка её не обходит.',
 not_ready:'Нет готовых данных для запуска.',
 busy:'Занято другой записью. Попробуйте позже.',
 failed:'Проход не удался.',
 unknown:'Неизвестно, начался ли запуск. Проверьте статус перед повтором.',
 unavailable:'Сейчас запустить нельзя: хранилище или исполнитель недоступны.',
 external_runner:'Прогнозы считают внешние задачи ChatGPT по своему расписанию. Сервер их запустить не может.',
});
const answer=(outcome,extra={})=>{
 const until=Number.isFinite(extra.until)?new Date(extra.until).toISOString():extra.until;
 return {outcome,text:RUN_NOW_TEXT[outcome],...(until?{until}:{}),...(extra.reason?{reason:String(extra.reason).slice(0,60)}:{})};
};
// ---- one mapping per scheduled path: its own typed result -> the closed outcome ----
const started=result=>answer(result.attached?'already_running':'started');
function epg(result){
 if(result?.started===true)return started(result);
 const reason=result?.reason;
 const outcome={in_progress:'already_running',complete:'already_done',not_due:'not_due',cooldown:'waiting',quarantined:'blocked',external:'off',switch_in_progress:'off',write_conflict:'busy',create_uncertain:'unknown'}[reason]||'unavailable';
 return answer(outcome,{reason,until:result?.until??result?.dueAt});
}
// `stopped` is the continuation's «nothing more to do», which is a finished day far more often than a hold: the stored continuation says which.
function discoveryStopped(continuation){
 if(!continuation)return 'unavailable';
 if(continuation.stage==='complete')return 'already_done';
 if(continuation.reason==='programme_changed')return 'not_ready';
 if(continuation.reason==='idle'||(!(continuation.remainingChunks>0)&&!['interrupted','missing_secret'].includes(continuation.reason)))return 'nothing_to_do';
 return 'blocked';
}
function discovery(result){
 if(result?.started===true)return started(result);
 const reason=result?.reason;
 if(reason==='stopped')return answer(discoveryStopped(result.continuation),{reason:result.continuation?.reason||reason});
 const outcome={authority_held:'blocked',authority_loading:'busy',authority_not_ready:'not_ready',busy:'busy',in_progress:'already_running',recovery_waiting:'waiting',epg_priority:'waiting',projector_window:'waiting',recovery_exhausted:'blocked',generation_unpublished:'not_ready',generation_handoff:'not_ready',
  write_conflict:'busy',start_uncertain:'unknown',intent_uncertain:'unknown'}[reason]||'unavailable';
 return answer(outcome,{reason,until:result?.dueAt??result?.windowUntil});
}
function letterboxd(result){
 if(result?.started===true)return started(result);
 const reason=result?.reason;
 const outcome={in_progress:'already_running',complete:'already_done',cooldown:'waiting',quarantined:'blocked',canary_hold:'blocked',external:'off',switch_in_progress:'off',write_conflict:'busy',create_uncertain:'unknown',status_unknown:'unknown',closed_interrupted:'failed'}[reason]||'unavailable';
 return answer(outcome,{reason,until:result?.until});
}
function enrichment(result){
 if(result?.kicked===true)return answer(result.mode==='running'?'already_running':'started');
 const reason=result?.reason;
 const outcome={not_active:'off',nothing_runnable:'nothing_to_do',background_paused:'paused',contended:'busy'}[reason]||'unavailable';
 return answer(outcome,{reason});
}
function people(result){
 if(result?.result==='created')return answer('started');
 if(result?.result==='running')return answer('already_running');
 if(result?.result==='held')return answer(result.reason==='background_paused'?'paused':'off',{reason:result.reason});
 return answer('unavailable',{reason:result?.result});
}
function producer(result){
 if(result?.ran!==true){
  const reason=result?.reason;
  return answer({held_by_delivery:'off',dormant:'off',epg_not_open:'not_ready',workflow_unavailable:'unavailable',marker_unreadable:'unavailable',authority_unreadable:'unavailable'}[reason]||'failed',{reason});
 }
 if(['launched','takeover','relaunch','reopen','recover'].some(key=>Number(result[key])>0))return answer('started');
 if(Number(result.identityCapped)>0||Number(result.held)>0)return answer('blocked',{reason:'held'});
 if(Number(result.wait)>0||Number(result.identityWait)>0)return answer('waiting');
 // an instance asleep on the pause was found and permitted
 if(Number(result.woken)>0)return answer('already_running');
 return answer('nothing_to_do',{reason:result.reason});
}
function posters(result){
 const state=result?.state;
 if(state==='completed')return answer('done');
 if(state==='idle')return answer('already_done');
 if(state==='stalled')return answer('blocked',{reason:result.reason});
 if(state!=='pending'&&state!=='skipped')return answer('failed',{reason:result?.reason||result?.stop});
 // «part of the work» only when something was checked; otherwise the stop reason says why nothing was
 if(result.checkedNow>0)return answer('partial');
 const outcome={busy:'busy',budget:'busy',cooldown:'waiting',rate_limit:'waiting'}[result.stop]||'failed';
 return answer(outcome,{reason:result.stop,until:outcome==='waiting'?result.nextRetryAt:undefined});
}
function notifications(result){
 if(result?.outcome==='ok')return answer('done');
 if(['window_unavailable','awaiting_replay'].includes(result?.outcome))return answer('not_ready',{reason:result.outcome});
 return answer('failed',{reason:result?.outcome});
}
// these sleep while paused instead of ending, so an instance from before the pause can be woken by the owner's run
const PARKING=['epg','discovery','letterboxd','producer'];
const OUTCOMES={epg,discovery,letterboxd,enrichment,people,producer,posters,notifications};

// -> null (claimed) | the answer of a refused claim
async function claim(env,projection,lease,now,holdMs=RUN_CLAIM_MS){
 const at=new Date(now).toISOString();
 const taken=await env.DB.prepare('INSERT INTO projection_run (projection,lease_id,lease_until,started_at) VALUES (?,?,?,?) ON CONFLICT(projection) DO UPDATE SET lease_id=excluded.lease_id,lease_until=excluded.lease_until,started_at=excluded.started_at,finished_at=NULL WHERE projection_run.lease_until IS NULL OR projection_run.lease_until<=? RETURNING lease_id')
  .bind(projection,lease,new Date(now+holdMs).toISOString(),at,at).first();
 if(taken)return null;
 const row=await env.DB.prepare('SELECT lease_until,finished_at FROM projection_run WHERE projection=?').bind(projection).first();
 return answer(row&&!row.finished_at?'already_running':'just_ran',{until:row?.lease_until});
}
async function release(env,projection,lease,outcome,intervalMs){
 try{
  const finished=new Date().toISOString();
  await env.DB.prepare('UPDATE projection_run SET lease_id=NULL,finished_at=?,lease_until=?,outcome=? WHERE projection=? AND lease_id=?')
   .bind(finished,new Date(Date.parse(finished)+intervalMs).toISOString(),outcome,projection,lease).run();
 }catch{/* the claim expires by itself */}
}
// The SCHEDULED firing under the same claim, so the button cannot start beside it however long it runs. The schedule never waits for and is never refused by the claim.
export async function scheduledRun(env,process,run,{now=Date.now(),lease=crypto.randomUUID()}={}){
 const projection='owner_run:'+process;
 let held=false;
 try{held=(await claim(env,projection,lease,now,SCHEDULED_CLAIM_MS))===null;}catch{/* no claim: the firing runs as before */}
 try{return await run();}
 finally{if(held)await release(env,projection,lease,'scheduled',RUN_DEFAULT_INTERVAL_MS);}
}
// `ports.run[process](env,now)` is the scheduled call; `ports.held(env,process)` the pause read; `ports.before[process](env,now)` an optional pure read that answers without running.
export async function runNow(env,process,{ports,now=Date.now(),lease=crypto.randomUUID()}){
 if(Object.hasOwn(RUN_NOW_UNAVAILABLE,process))return answer(RUN_NOW_UNAVAILABLE[process]);
 if(!RUN_NOW_PROCESSES.includes(process))return null;
 const held=await ports.held(env,process);
 if(held==='unreadable')return answer('unavailable',{reason:'pause_unreadable'});
 const ownerAt=held?new Date(now).toISOString():null;
 const projection='owner_run:'+process;
 try{
  const early=ports.before?.[process]?await ports.before[process](env,now):null;
  if(early)return answer(early.outcome,early);
  const refused=await claim(env,projection,lease,now);
  if(refused)return refused;
 }catch{return answer('unavailable',{reason:'storage_unavailable'});}
 let result;
 try{result=OUTCOMES[process](await ports.run[process](env,now,ownerAt));}
 catch{result=answer('failed',{reason:'exception'});}
 await release(env,projection,lease,result.outcome,RUN_INTERVAL_MS[process]||RUN_DEFAULT_INTERVAL_MS);
 if(!ownerAt)return result;
 const waking=result.outcome==='already_running'&&PARKING.includes(process)?' Начатый до паузы запуск продолжит работу в течение 15 минут.':'';
 return {...result,paused:true,text:result.text+waking+' Пауза остаётся.'};
}
