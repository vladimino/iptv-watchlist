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
  processes:Object.fromEntries(BackgroundPause.BACKGROUND_PAUSE_PROCESSES.map(name=>[name,row(name)])),watchlistDrained};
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
