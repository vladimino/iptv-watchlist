// AIR-825 / ADR 0241 slice S4b, INACTIVE owner Admin composition (owner decision 2026-12-09), the Phase 1 read/classify verification of the reverse resolve-or-import transport:
//  POST /api/admin/letterboxd/reverse-verification   {action:'preview'|'run', phase:'phase1', ids:['27205','603','128876'], pinDigest?}
// Behind the same owner authorization as the other admin writes (the Worker verifies the Access JWT, the audience `ADMIN_ACCESS_AUD`, the expiry and the owner subject `ADMIN_OWNER_EMAIL`, plus its own Origin, the action
// header `X-IPTV-Admin-Action: letterboxd_reverse_verification` and a JSON content type; unconfigured is closed, 503). Nothing calls this route automatically: no cron, Workflow, Task, self-fetch or UI.
// DEPLOYED INACTIVE. `preview` is read-only: it re-reads the Phase 0 pins (indexed D1 SELECTs) and reports them with their digest and why execution is refused; no external request, no write. `run` is refused with
// `execution_not_authorized` BEFORE its first effect (no pin read, no fetch, no coordinator, no write) while `LetterboxdReverseVerification.REVERSE_VERIFICATION_GRANT` is null, which it is at delivery; with a grant it
// still refuses without a durable one-shot intent mechanism (`seam.intent`, which the Worker never supplies: a filled grant alone never executes) and on a changed phase, id set, pin digest or live pin. Phase 2 (an import), the zero-result recognizer, Discovery/S7 and every other route are not reachable here. The fourth parameter of the route function is a TEST
// SEAM (grant, intent, admission reader, fetch, coordinator, sleep, preflight); the Worker calls the route with three arguments and never supplies one.
// Contracts: docs/runbooks/letterboxd-reverse-resolve.md (the proposal and its gates), docs/reference/api/admin.md (the route).
const LRV_BODY_LIMIT=1024;
const LRV_PIN=/^P0\.[0-9a-f]{32}$/;
// refusals that are a state of the world (the owner can read them and retry later) versus a malformed request
const LRV_REFUSAL_STATUS={no_grant:409,grant_invalid:409,grant_expired:409,phase_not_authorized:409,ids_not_authorized:409,pins_unreadable:503,cooldown_not_enforced:409,upstream_cooldown:409,yield_to_watchlist:409,pin_mismatch:409,composition_incomplete:503,composition_deadline_exceeded:503,sync_not_cloudflare:409,watchlist_writes_held:409,watchlist_owner_mismatch:409,ratings_not_idle:409,sync_busy:409,sync_quarantined:409,intent_mechanism_absent:409,already_claimed:409,intent_unavailable:503};
async function lrvBody(request){
 const length=request.headers.get('Content-Length');
 if(length!==null&&(!/^\d{1,9}$/.test(length)||Number(length)>LRV_BODY_LIMIT))return {error:'body_too_large'};
 let text;try{text=await request.text();}catch{return {error:'invalid_json'};}
 if(text.length>LRV_BODY_LIMIT)return {error:'body_too_large'};
 let value;try{value=JSON.parse(text);}catch{return {error:'invalid_json'};}
 if(!value||typeof value!=='object'||Array.isArray(value))return {error:'invalid_json'};
 const keys=Object.keys(value).sort().join(',');
 if(!['action,ids,phase','action,ids,phase,pinDigest'].includes(keys))return {error:'invalid_body'};
 if(value.action!=='preview'&&value.action!=='run')return {error:'invalid_action'};
 if(value.phase!=='phase1')return {error:'invalid_phase'};
 if(!Array.isArray(value.ids)||value.ids.length>8||value.ids.some(id=>typeof id!=='string'||!/^[1-9]\d{0,11}$/.test(id)))return {error:'invalid_ids'};
 if(Object.hasOwn(value,'pinDigest')&&(typeof value.pinDigest!=='string'||!LRV_PIN.test(value.pinDigest)))return {error:'invalid_pin_digest'};
 return {value};
}
// Watchlist priority as one indexed read (the same definition the pins use): a due pending admission row means Watchlist work goes first. An unreadable answer yields too.
function lrvYield(env){
 return async()=>{
  try{
   const row=await env.DB.prepare('SELECT 1 AS due FROM watchlist_admission_pending WHERE state = ? AND (next_retry_at IS NULL OR next_retry_at <= ?) LIMIT 1').bind('pending',new Date().toISOString()).first();
   return !!row;
  }catch{return true;}
 };
}
// The preflight of a positive id: the indexed settled-pair read (a Film that already has a Letterboxd id leaves the set) and the TMDB movie-detail check (one movie document, not adult, not video).
// Only an AFFIRMATIVE answer leaves the set (`kind:'ineligible'`); an unreadable identity, a TMDB stop or an unavailable/unknown TMDB answer is `uncertain`/`stop` and halts the run.
function lrvPreflight(env,coordinator){
 return async (tmdb,ctx={})=>{
  // every send of this preflight goes through the composition's latched physical boundary (`ctx.fetchImpl`), under the coordinator guard
  const base=ctx.fetchImpl||fetch;
  const net=coordinator&&typeof coordinator.guard==='function'?coordinator.guard(base):base;
  let identity;
  try{identity=await CanonicalCatalogReader.catalogFilmIdentityBridge(env,'tmdb_'+tmdb);}
  catch{return {ok:false,kind:'uncertain',reason:'identity_unavailable'};}
  if(identity?.state==='ok'&&identity.lid)return {ok:false,kind:'ineligible',reason:'already_settled'};
  if(identity?.state!=='ok'&&identity?.state!=='absent')return {ok:false,kind:'uncertain',reason:'identity_'+String(identity?.state||'unavailable')};
  let found;
  try{found=await LetterboxdRatedCandidates.movieDetail(env,tmdb,net);}
  catch{return {ok:false,kind:'stop',reason:'tmdb_failed'};}
  if(found?.stop)return {ok:false,kind:'stop',reason:String(found.stop)};
  if(!found?.detail)return {ok:false,kind:'uncertain',reason:'tmdb_'+String(found?.state||'unavailable')};
  if(String(found.detail.id)!==String(tmdb))return {ok:false,kind:'uncertain',reason:'tmdb_id_mismatch'};
  if(found.detail.adult===true||found.detail.video===true)return {ok:false,kind:'ineligible',reason:'tmdb_not_eligible'};
  return {ok:true};
 };
}
async function adminReverseVerificationRoute(request,env,url,seam={}){
 if(request.method!=='POST')return adminError('method_not_allowed',405);
 if(request.headers.get('Origin')!==url.origin)return adminError('origin_not_allowed',403);
 if(request.headers.get('X-IPTV-Admin-Action')!=='letterboxd_reverse_verification')return adminError('action_not_allowed',403);
 if(mcpMediaType(request.headers.get('Content-Type'))!=='application/json')return adminError('content_type_not_json',415);
 const access=await identityOwnerAccess(request,env);
 if(!access.ok)return adminError(access.code,access.status);
 const parsed=await lrvBody(request);
 if(parsed.error)return adminError(parsed.error,400);
 if(typeof LetterboxdReverseVerification==='undefined')return adminError('reader_unavailable',503);
 const V=LetterboxdReverseVerification;
 const {action,phase,ids,pinDigest}=parsed.value;
 const grant=Object.hasOwn(seam,'grant')?seam.grant:V.REVERSE_VERIFICATION_GRANT;
 const readAdmission=typeof seam.readAdmission==='function'?seam.readAdmission:typeof LetterboxdAdmissionAuthority!=='undefined'?async()=>{const authority=await LetterboxdAdmissionAuthority.readAdmissionAuthority(env);return {state:authority.state??authority.mode??null,generation:authority.generation??null};}:null;
 const readRatings=typeof seam.readRatings==='function'?seam.readRatings:typeof LetterboxdRatings!=='undefined'?async()=>{const status=await LetterboxdRatings.status(env);return {pipeline:V.strictRatingsPipeline(status)};}:null;
 const pinReaders={readAdmission,readRatings};
 const request1={phase,ids,pinDigest};
 if(action==='preview'){
  // read-only: the pins and the reason execution is (not) possible now; no external request and no write
  const pinsRead=await V.readPhase0Pins(env,pinReaders);
  const decision=V.evaluateAuthorization({grant,request:request1,pinsRead});
  return json({action:'preview',phase,ids,by:access.by,pins:pinsRead.pins,pinDigest:pinsRead.digest,unreadable:pinsRead.unreadable,executable:decision.ok===true&&!!seam.intent,refusal:decision.ok?(seam.intent?null:'intent_mechanism_absent'):decision.reason,committed:false});
 }
 // run: nothing is read, fetched or written while no grant exists
 if(grant===null||grant===undefined)return json({error:'execution_not_authorized',reason:'no_grant',committed:false},409);
 // STRUCTURALLY refused without a durable one-shot intent: a grant constant alone never executes. The Worker supplies none (the durable AdminActions-style confirmation/intent/receipt is a later reviewed delivery),
 // so this refuses before any pin read, request or write even with a filled grant.
 const intent=seam.intent;
 if(!intent||typeof intent.claim!=='function')return json({error:'execution_not_authorized',reason:'intent_mechanism_absent',committed:false},409);
 const totalMs=Number.isFinite(seam.totalMs)&&seam.totalMs>0?seam.totalMs:V.REVERSE_TOTAL_MS;
 const endsAt=Date.now()+totalMs;
 const firstRead=await V.withinDeadline(endsAt,()=>V.readPhase0Pins(env,pinReaders));
 if(firstRead.expired)return json({error:'execution_not_authorized',reason:'composition_deadline_exceeded',committed:false},503);
 const pinsRead=firstRead.value;
 const decision=V.evaluateAuthorization({grant,request:request1,pinsRead});
 if(!decision.ok)return json({error:'execution_not_authorized',reason:decision.reason,committed:false,...(decision.until!==undefined?{until:decision.until}:{}),...(decision.unreadable?{unreadable:decision.unreadable}:{})},LRV_REFUSAL_STATUS[decision.reason]||409);
 // the pre-send claim, before the first effect and never released: a repeated or interrupted submission for the same {phase, ids, pins} is refused and can never send again
 let claimed;
 try{const claim=await V.withinDeadline(endsAt,()=>intent.claim('reverse-verification:'+phase+':'+ids.join(',')+':'+pinsRead.digest));if(claim.expired)return json({error:'execution_not_authorized',reason:'composition_deadline_exceeded',committed:false},503);claimed=claim.value;}catch{return json({error:'execution_not_authorized',reason:'intent_unavailable',committed:false},503);}
 if(!claimed||claimed.claimed!==true)return json({error:'execution_not_authorized',reason:'already_claimed',committed:false},409);
 const fetchImpl=seam.fetchImpl||fetch;
 const coordinator=seam.coordinator||(typeof UpstreamCooldown==='undefined'?null:UpstreamCooldown.createCoordinator(env,{caller:'reverse-verification'}));
 const recheckPins=async()=>{
  const again=await V.readPhase0Pins(env,pinReaders);
  const result=V.evaluateAuthorization({grant,request:request1,pinsRead:again});
  return result.ok?{ok:true}:{ok:false,reason:result.reason};
 };
 try{
  const result=await V.runPhase1({
   env,ids,fetchImpl,coordinator,tools:letterboxdPageTools(),recheckPins,
   preflight:seam.preflight||lrvPreflight(env,coordinator),
   yieldToWatchlist:seam.yieldToWatchlist||lrvYield(env),
   sleep:seam.sleep||(ms=>new Promise(resolve=>setTimeout(resolve,ms))),
   spacingMs:seam.spacingMs,totalMs,endsAt,now:seam.now,
  });
  if(!result.ok)return json({error:'execution_not_authorized',reason:result.reason,missing:result.missing??null,committed:false},LRV_REFUSAL_STATUS[result.reason]||409);
  return json({action:'run',phase,ids,by:access.by,pinDigest:pinsRead.digest,outcomes:result.outcomes,stopped:result.stopped,control:result.control,requests:result.requests});
 }catch{
  return adminError('unavailable',503);
 }
}
