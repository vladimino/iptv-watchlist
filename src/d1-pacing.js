// D1 pacing of the enrichment loops: the Film drain and the Person unit loop slow down under D1 pressure instead of running at full speed into the next refusal. Healthy work is never delayed.
// Pressure is read from the statement counter of the run (`countingEnv`), so an `overloaded` answer a caller swallowed counts too. The wait is a plain timer: no D1 call, no Workflow step, nothing stored.
export const PACE_MIN_MS=2000,PACE_MAX_MS=30000;
// "clearly slow": the mean D1 round trip of one item, well above an instance placed far from the primary; fewer round trips than the sample are not judged
export const SLOW_CALL_MS=500,SLOW_SAMPLE_CALLS=5;
// one Workflow step attempt has a time limit, so a step or slice that has waited this long ends and the next one goes on with the same delay
export const PACE_STEP_WAIT_MS=180000;
export const raisedPace=delayMs=>delayMs?Math.min(PACE_MAX_MS,delayMs*2):PACE_MIN_MS;
export const easedPace=delayMs=>delayMs/2<PACE_MIN_MS?0:Math.round(delayMs/2);
export const timerSleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
// `sleep` null: no pacing (a direct offline run of a drain). -> {observe, wait, delayMs}
export function createPacer({lane,counter,delayMs=0,sleep=null}){
 let delay=sleep?Math.min(PACE_MAX_MS,Math.max(0,Number(delayMs)||0)):0;
 const seen={calls:0,ms:0,overloaded:0};
 return {
  get delayMs(){return delay;},
  // judges everything the counter saw since the previous call: one item
  observe(){
   const calls=counter.calls-seen.calls,ms=counter.ms-seen.ms,overloaded=counter.overloaded-seen.overloaded;
   Object.assign(seen,{calls:counter.calls,ms:counter.ms,overloaded:counter.overloaded});
   if(!sleep||!calls)return;
   const msPerCall=Math.round(ms/calls),cause=overloaded?'overloaded':calls>=SLOW_SAMPLE_CALLS&&msPerCall>=SLOW_CALL_MS?'slow':null;
   const next=cause?raisedPace(delay):easedPace(delay);
   if(next===delay)return;
   try{console.warn(JSON.stringify({event:'d1_pacing',lane,delayMs:next,fromMs:delay,cause:cause||'recovered',msPerCall,overloaded,...(overloaded&&counter.overloadClass?{d1Error:counter.overloadClass}:{})}));}catch{/* logging never changes the outcome */}
   delay=next;
  },
  // -> the milliseconds asked of the timer
  async wait(){if(delay)await sleep(delay);return delay;},
 };
}
