// AIR-1089 (ADR 0293): the recovery actions of admin_preview / admin_execute. Each one calls the writer behind the Admin route of the same action (src/admin/*), never the route and its browser checks.
const text=max=>({type:'string',minLength:1,maxLength:max});
const properties={
 key:text(600),pin:text(2000),requestId:{type:'string',pattern:'^[A-Za-z0-9_-]{16,80}$'},effect:{type:'string',enum:['assign','reject','revoke']},tmdbId:{type:'string',pattern:'^[1-9][0-9]{0,11}$'},
 basis:text(2000),supersedes:{type:'string',pattern:'^[A-Za-z0-9_-]{16,80}$'},keys:{type:'array',minItems:1,maxItems:10,items:text(600)},
 filmId:{type:'string',pattern:'^tmdb_[1-9][0-9]{0,11}$'},films:text(4100),mode:text(60),ttlHours:{type:'integer',minimum:1,maximum:168},scopeHash:{type:'string',pattern:'^[0-9a-f]{64}$'},cohortId:{type:'string',pattern:'^pr_[0-9a-f]{24}$'},
};
const get=(route,path,params,env)=>{
 const url=new URL('/api/admin/'+path,'https://iptv.internal');
 for(const [name,value] of Object.entries(params))if(value!==undefined)url.searchParams.set(name,String(value));
 return route(new Request(url),env,url);
};
const recovery=(action,params,env)=>get(action==='discovery-recovery'?adminDiscoveryRecoveryRoute:adminDiscoveryReconsiderRoute,action,params,env);
const register=spec=>mcpAdminAction({properties,...spec});
const subjectKey=confirmation=>({idempotencyKey:confirmation.idempotencyKey});

register({
 name:'discovery_reconsider',summary:'lift the terminal fence of one discovery observation (key)',
 preview:{required:['key'],optional:['pin'],read:(args,env)=>recovery('discovery-recovery',args,env)},
 confirm:{required:['key','pin']},
 issue:(args,env)=>drConfirmApply(env,{...args,accepted:true}),
 run:(confirmation,env)=>drExecuteApply(env,{confirmation}),
 readback:(confirmation,env)=>recovery('discovery-recovery/receipt',subjectKey(confirmation),env),
});
register({
 name:'discovery_identity_correct',summary:'assign or reject one movie id on one observation (key, effect, tmdbId, basis; supersedes names a saved action)',
 preview:{required:['key'],optional:['pin'],read:(args,env)=>recovery('discovery-recovery',args,env)},
 confirm:{required:['key','pin','effect','tmdbId','basis'],optional:['supersedes']},
 issue:({supersedes,...args},env)=>diConfirmApply(env,{...args,accepted:true,...(supersedes?{supersedes:{requestId:supersedes}}:{})}),
 run:(confirmation,env)=>diExecuteApply(env,{confirmation}),
 readback:(confirmation,env)=>recovery('discovery-recovery/identity-receipt',subjectKey(confirmation),env),
});
register({
 name:'discovery_identity_revoke',summary:'revoke one saved identity correction (key, requestId of that action, basis)',
 preview:{required:['key','requestId'],read:(args,env)=>recovery('discovery-recovery/revoke-preview',args,env)},
 confirm:{required:['key','pin','requestId','basis']},
 issue:(args,env)=>dvConfirmApply(env,{...args,accepted:true}),
 run:(confirmation,env)=>dvExecuteApply(env,{confirmation}),
 readback:(confirmation,env)=>recovery('discovery-recovery/identity-receipt',subjectKey(confirmation),env),
});
register({
 name:'discovery_identity_group_assign',summary:'assign one movie to up to ten selected observations (tmdbId, keys, basis)',
 preview:{required:['tmdbId'],read:(args,env)=>recovery('discovery-recovery/group-preview',args,env)},
 confirm:{required:['tmdbId','pin','keys','basis']},
 issue:(args,env)=>igConfirmApply(env,{...args,accepted:true}),
 run:(confirmation,env)=>igExecuteApply(env,{confirmation}),
 readback:(confirmation,env)=>recovery('discovery-recovery/group-receipt',{groupKey:confirmation.idempotencyKey},env),
});

// The policy exclusion has no confirmation of its own, so the framework issues one. Its version is the digest of the previewed policy, state and affected observations.
const policyPreview=async(filmId,env)=>{const response=await recovery('discovery-recovery/policy-exclude',{filmId},env);return {status:response.status,ok:response.ok,body:await response.json()};};
const policyVersion=async body=>await adminDigest(JSON.stringify([body.policy??null,body.reason??null,(body.observations||[]).map(row=>[row.key??null,row.decisionHash??null,row.tmdbId??null])]));
// The writer's own action record of this idempotency key: written only after its exclusion landed.
const policyExecuted=async(idempotencyKey,filmId,env)=>{const object=await env.BUCKET.get(peActionKey(idempotencyKey)),record=object?await object.json():null;return record?.filmId===filmId&&Boolean(record.receipt);};
register({
 name:'catalog_policy_exclude',summary:'exclude one documentary or concert-recording Film from Discovery admission (filmId)',
 preview:{required:['filmId'],read:(args,env)=>recovery('discovery-recovery/policy-exclude',args,env)},
 confirm:{required:['filmId']},
 capability:{id:'catalog_policy_exclude',version:1,subjectKinds:['film'],healthActionCode:'catalog_policy_exclude',budget:{maxRecords:1,maxWritesPerRecord:3},compensation:{kind:'manual'}},
 async observe({filmId},env){
  const read=await policyPreview(filmId,env);
  if(!read.ok)return Response.json(read.body,{status:read.status});
  if(!read.body.available)return Response.json({error:'not_eligible',refusal:'not_eligible',reason:read.body.reason??null},{status:409});
  const version=await policyVersion(read.body);
  return {pin:'policy.'+version.slice(0,32),subject:{kind:'film',id:filmId},records:[{id:filmId,version}],details:read.body};
 },
 applied:(stored,env)=>policyExecuted(stored.confirmation.idempotencyKey,stored.args.filmId,env),
 async run(confirmation,env,stored){
  const {filmId}=stored.args,read=await policyPreview(filmId,env);
  // Compare the fresh state with the confirmed one. An applied exclusion goes to the writer (which answers the replay and reconciles the queue) only when this key applied it.
  if(read.body.reason==='already_applied'?!await policyExecuted(confirmation.idempotencyKey,filmId,env):!read.ok||!read.body.available||confirmation.pin!=='policy.'+(await policyVersion(read.body)).slice(0,32))return Response.json({error:'record_changed',refusal:'record_changed'},{status:409});
  return peExecuteApply(env,{filmId,idempotencyKey:confirmation.idempotencyKey});
 },
 readback:(confirmation,env,stored)=>recovery('discovery-recovery/policy-exclude',{filmId:stored.args.filmId},env),
});

// ADR 0165. The writer re-runs its own preview and requires the same scopeHash (its compare-and-swap) and replays by idempotency key.
const cohortGet=(cohortId,env)=>get(adminPredictionRecoveryIntentRoute,'prediction-recovery-intent/cohort',{id:cohortId},env);
register({
 name:'prediction_recovery_intent',summary:'confirm a bounded prediction recovery intent (films as a comma list, mode, ttlHours)',
 preview:{required:['films','mode'],optional:['ttlHours'],read:(args,env)=>get(adminPredictionRecoveryIntentRoute,'prediction-recovery-intent/preview',args,env)},
 confirm:{required:['films','mode','scopeHash'],optional:['ttlHours']},
 capability:{id:'prediction_recovery_intent',version:1,subjectKinds:['cohort'],healthActionCode:'prediction_recovery_intent',budget:{maxRecords:1,maxWritesPerRecord:10},compensation:{kind:'manual',guidance:'Cancel the cohort with prediction_recovery_cancel.'}},
 async observe({films,mode,ttlHours,scopeHash,idempotencyKey},env){
  const response=await get(adminPredictionRecoveryIntentRoute,'prediction-recovery-intent/preview',{films,mode,ttlHours},env),body=await response.json();
  if(!response.ok)return Response.json(body,{status:response.status});
  if(body.scopeHash!==scopeHash)return Response.json({error:'stale_scope',refusal:'stale_scope',scopeHash:body.scopeHash},{status:409});
  if(!body.confirmable)return Response.json({error:body.refusal,refusal:body.refusal},{status:409});
  const cohortId=await PredictionRecoveryIntent.cohortIdFor(idempotencyKey);
  return {pin:scopeHash,subject:{kind:'cohort',id:cohortId},records:[{id:cohortId,version:scopeHash}],details:body};
 },
 applied:async(stored,env)=>Boolean((await PredictionRecoveryIntent.readCohort(env,{idempotencyKey:stored.confirmation.idempotencyKey})).cohort),
 run:(confirmation,env,stored)=>{const {films,mode,ttlHours,scopeHash}=stored.args;return predictionRecoveryIntentConfirm(env,{films,mode,ttlHours,scopeHash,idempotencyKey:confirmation.idempotencyKey});},
 readback:async(confirmation,env)=>cohortGet(confirmation.subject.id,env),
});
register({
 name:'prediction_recovery_cancel',summary:'cancel a confirmed prediction recovery cohort (cohortId)',
 preview:{required:['cohortId'],read:({cohortId},env)=>cohortGet(cohortId,env)},
 confirm:{required:['cohortId']},
 capability:{id:'prediction_recovery_cancel',version:1,subjectKinds:['cohort'],healthActionCode:'prediction_recovery_cancel',budget:{maxRecords:1,maxWritesPerRecord:10}},
 async observe({cohortId},env){
  const response=await cohortGet(cohortId,env),body=await response.json();
  if(!response.ok||!body.cohort)return Response.json(body,{status:response.ok?409:response.status});
  if(body.cohort.state!=='active')return Response.json({error:'not_eligible',refusal:'not_eligible',reason:body.cohort.state},{status:409});
  return {pin:'cohort.'+body.cohort.state,subject:{kind:'cohort',id:cohortId},records:[{id:cohortId,version:body.cohort.state}],details:body};
 },
 // A cancel carries no key in the cohort, so only the framework's own execution mark proves this confirmation ran.
 applied:stored=>Boolean(stored.executedAt),
 async run(confirmation,env,stored){
  try{return Response.json(await PredictionRecoveryIntent.cancelCohort(env,stored.args.cohortId));}
  catch(error){const code=typeof error?.code==='string'&&error.code.startsWith('recovery_')?error.code:'recovery_unavailable';return Response.json({error:code,refusal:code},{status:code==='recovery_unavailable'?503:409});}
 },
 readback:(confirmation,env,stored)=>cohortGet(stored.args.cohortId,env),
});
