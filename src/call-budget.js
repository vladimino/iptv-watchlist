// AIR-1289 / AIR-1260: the bound of one owner call that takes several pieces of work (the «Лимб» answer packet and the Collections import).
// The weights are D1 queries a caller charges before each piece; the first piece is always taken, so a call never ends without progress.
export function callBudget({queries,ms,started=Date.now()}){
 let spent=0;
 return {take(cost){
  if(spent&&(spent+cost>queries||Date.now()-started>=ms))return false;
  spent+=cost;
  return true;
 }};
}

// How many TMDB reads such a call has in flight at once.
export const TMDB_PARALLEL=5;
export async function inTmdbGroups(list,work){
 for(let at=0;at<list.length;at+=TMDB_PARALLEL)await Promise.all(list.slice(at,at+TMDB_PARALLEL).map(work));
}

// AIR-1289 / AIR-1260: every write of such a call wants to wake the enrichment drain; the call asks once, when its writes are done, also after an early stop or a
// throw. A call cut short leaves the wake to the scheduled reconcile. `run` gets the env whose writers only mark the wish (`env.deferredWake`).
export async function withOneWake(rawEnv,run){
 const env={...rawEnv,deferredWake:{wanted:false}};
 try{return await run(env);}
 finally{
  if(env.deferredWake.wanted&&typeof CatalogEnrichmentRunner!=='undefined')try{
   if(await CatalogEnrichmentRunner.hasRunnable(env,{now:new Date().toISOString()}))await CatalogEnrichmentRunner.kick({...env,deferredWake:null});
  }catch{/* the reconcile recovers a lost wake */}
 }
}
