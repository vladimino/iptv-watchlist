// AIR-1157 (ADR 0303): «Фоновые процессы» on the Settings page.
//  GET  /api/admin/background   a pure read: whether the pause table exists, «stop all», and each process with its own switch.
//  POST /api/admin/background   {process, paused}: the same owner guards as the other Settings writes (Origin, action header, JSON, Access, owner). Idempotent.
// Catalog Enrichment keeps its own pause (/api/admin/settings/catalog-enrichment); only «stop all» holds it from here.
const BACKGROUND_PAUSE_ACTION='background_pause';
async function backgroundPauseView(env){
 const state=await BackgroundPause.readBackgroundPause(env);
 const row=name=>state.rows[name]||{paused:false,revision:0,changedAt:null};
 // the Watchlist scan has its own older drain switch, shown so the Letterboxd row never claims more than it runs
 let watchlistDrained=null;
 try{const mode=await env.DB.prepare('SELECT drain FROM letterboxd_sync_mode WHERE id = 1').first();watchlistDrained=String(mode?.drain||'').startsWith('scan_stopped');}catch{watchlistDrained=null;}
 return {available:state.available,...(state.available?{}:{reason:state.reason}),stopAll:row(BackgroundPause.BACKGROUND_PAUSE_ALL),
  processes:Object.fromEntries(BackgroundPause.BACKGROUND_PAUSE_PROCESSES.map(name=>[name,row(name)])),watchlistDrained,
  runNow:Object.fromEntries([...BackgroundRun.RUN_NOW_PROCESSES.map(name=>[name,{available:true}]),...Object.entries(BackgroundRun.RUN_NOW_UNAVAILABLE).map(([name,reason])=>[name,{available:false,reason,text:BackgroundRun.RUN_NOW_TEXT[reason]}])])};
}
async function adminBackgroundRoute(request,env,url){
 if(request.method==='GET'||request.method==='HEAD'){try{return json(await backgroundPauseView(env));}catch{return adminError('unavailable',503);}}
 if(request.method!=='POST')return adminError('method_not_allowed',405);
 if(request.headers.get('Origin')!==url.origin)return adminError('origin_not_allowed',403);
 if(request.headers.get('X-IPTV-Admin-Action')!==BACKGROUND_PAUSE_ACTION)return adminError('action_not_allowed',403);
 if(mcpMediaType(request.headers.get('Content-Type'))!=='application/json')return adminError('content_type_not_json',415);
 const access=await identityOwnerAccess(request,env);
 if(!access.ok)return adminError(access.code,access.status);
 const parsed=await identityOwnerBody(request);
 if(parsed.error)return adminError(parsed.error,400);
 const body=parsed.value;
 if(Object.keys(body).some(key=>!['process','paused'].includes(key))||typeof body.paused!=='boolean'
  ||![BackgroundPause.BACKGROUND_PAUSE_ALL,...BackgroundPause.BACKGROUND_PAUSE_PROCESSES].includes(body.process))return adminError('invalid_request',400);
 let state;
 try{state=await BackgroundPause.readBackgroundPause(env);}catch{return adminError('unavailable',503);}
 if(!state.available)return adminError(state.reason==='schema_missing'?'schema_missing':'unavailable',503);
 try{await BackgroundPause.setBackgroundPause(env,{process:body.process,paused:body.paused,by:access.by,at:new Date().toISOString()});}
 catch{return json({error:'storage_unavailable',outcome:'unknown'},503);}
 let view=null;
 try{view=await backgroundPauseView(env);}catch{/* the write is known; only the readback failed */}
 return json({ok:true,outcome:'applied',process:body.process,paused:body.paused,state:view});
}
// ADR 0307: «Запустить сейчас».  POST /api/admin/background/run {process}: the same owner guards as the pause write. Each port is the call the schedule makes. Under a pause `at`
// is the press: the Workflow instance this run creates or finds gets a permit, and nothing chained to it does.
const BACKGROUND_RUN_ACTION='background_run';
function backgroundRunPorts(){
 const owned=(env,binding,process,at)=>BackgroundPause.ownerRunEnv(env,binding,process,{at});
 return {
  held:(env,process)=>BackgroundPause.backgroundHeld(env,process),
  // posters: what the weekly firing would do, read first, so an idle week, a cooldown or a failed week is answered without a run
  before:{posters:async(env,now)=>{
   const quiet=BackgroundRun.postersFiringWindow(now);
   if(quiet)return {outcome:'schedule_soon',until:quiet};
   const read=await CatalogPosterWeekly.readCheckpoint(env);
   if(read.status==='invalid'||read.status==='unreadable')return {outcome:'unavailable',reason:'checkpoint_'+read.status};
   const checkpoint=read.checkpoint;
   if(CatalogPosterWeekly.plan(checkpoint,now)!=='idle'||CatalogPosterWeekly.undelivered(checkpoint).length)return null;
   if(checkpoint.status==='running')return {outcome:'already_running'};
   if(checkpoint.status==='pending')return {outcome:'waiting',until:checkpoint.nextRetryAt};
   return {outcome:checkpoint.status==='failed'?'blocked':'already_done',until:CatalogPosterWeekly.nextFiring(now)};
  }},
  run:{
   epg:(env,now,at)=>EpgOrchestration.ensure(owned(env,'EPG_WORKFLOW','epg',at),{now,chain:!at}),
   discovery:async(env,now,at)=>{
    const out=await reconcileDiscoveryWorkflow(owned(env,'DISCOVERY_WORKFLOW','discovery',at),{});
    if(out?.reason!=='stopped')return out;
    let continuation=null;
    try{continuation=(await readContinuation(env)).record??null;}catch{/* answered as unavailable */}
    return {...out,continuation};
   },
   // one attempt: the tick's own retries (30 s, 90 s apart) belong to the cron
   letterboxd:(env,now,at)=>LetterboxdSync.ensure(owned(env,'LETTERBOXD_WORKFLOW','letterboxd',at),{now,ports:letterboxdPorts(env),retry:false}),
   enrichment:async(env,now,at)=>{const out=await CatalogEnrichmentRunner.reconcile(owned(env,'CATALOG_ENRICHMENT_WORKFLOW','enrichment',at),{ownerAt:at});return out.reconciled===false||out.created===false?{kicked:false,reason:out.reason}:out;},
   people:(env,now,at)=>PersonEnrichmentRunner.reconcilePerson(owned(env,'PERSON_ENRICHMENT_WORKFLOW','people',at),{ownerAt:at}),
   producer:(env,now,at)=>CanonicalProducerWorkflow.reconcileProducerChain(owned(env,'PRODUCER_WORKFLOW','producer',at),{now,wake:Boolean(at)}),
   posters:(env,now)=>CatalogPosterWeekly.run(env,{now,manual:{budgetMs:BackgroundRun.POSTERS_MANUAL_BUDGET_MS},events:typeof CatalogPosterEventsD1!=='undefined'&&typeof EventAuthority!=='undefined'?{deliver:CatalogPosterEventsD1.deliverOwedPosterEvents,guard:EventAuthority.guardLegacyEventWrite,bracket:EventAuthority.withLegacyEventWrite}:null}),
   notifications:(env,now)=>NotificationReconciler.reconcileNotifications(env,{now,predictions:typeof PredictionWiring!=='undefined'?{readRoute:()=>PredictionWiring.route(env),repository:PredictionWiring.repositoryFor(env)}:{}}),
  },
 };
}
async function adminBackgroundRunRoute(request,env,url,execution){
 if(request.method!=='POST')return adminError('method_not_allowed',405);
 if(request.headers.get('Origin')!==url.origin)return adminError('origin_not_allowed',403);
 if(request.headers.get('X-IPTV-Admin-Action')!==BACKGROUND_RUN_ACTION)return adminError('action_not_allowed',403);
 if(mcpMediaType(request.headers.get('Content-Type'))!=='application/json')return adminError('content_type_not_json',415);
 const access=await identityOwnerAccess(request,env);
 if(!access.ok)return adminError(access.code,access.status);
 const parsed=await identityOwnerBody(request);
 if(parsed.error)return adminError(parsed.error,400);
 const body=parsed.value;
 if(Object.keys(body).some(key=>key!=='process')||typeof body.process!=='string')return adminError('invalid_request',400);
 // a closed tab or a dropped connection does not cancel a started pass at once: the runtime keeps it for its grace period after the client is gone
 const pass=BackgroundRun.runNow(env,body.process,{ports:backgroundRunPorts()});
 execution?.waitUntil?.(pass.catch(()=>{}));
 const result=await pass;
 if(!result)return adminError('invalid_request',400);
 return json({ok:true,process:body.process,...result});
}
