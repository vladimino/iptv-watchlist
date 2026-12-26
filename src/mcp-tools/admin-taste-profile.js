// AIR-1126 (ADR 0293 amendment of 25 Dec 2026): the taste-profile publication of admin_preview / admin_execute. The writer is `publishProfile` (src/enrichment.js, ADR 0031), the function behind
// PUT /api/enrichment/profile; preview is its dry run. There is no second validator, writer or compare-and-swap here. The profile is sent at confirm and kept in the stored record, so `run` carries
// only the confirmation.
const properties={
 profile:{type:'object'},changeImpact:{type:'object'},
 profileVersion:{type:'integer',minimum:1,maximum:Number.MAX_SAFE_INTEGER},
 // The version that is current now, 0 when no profile is published.
 expectedProfileVersion:{type:'integer',minimum:0,maximum:Number.MAX_SAFE_INTEGER},
};
const refuse=(refusal,status=409,extra={})=>Response.json({error:refusal,refusal,...extra},{status});
const command=args=>({schemaVersion:1,version:args.profileVersion,profile:args.profile,...(args.changeImpact===undefined?{}:{changeImpact:args.changeImpact})});
const summary=current=>({currentVersion:current?.version??0,currentProfileHash:current?.profileHash??null});
// -> the publisher's answer as a refusal of this framework; its own fields (code, changedFields, profileHash, declarationSha256) are kept.
const refusalOf=async(response,current)=>{const body=await response.json();return refuse(body.code??'invalid_profile',response.status,{...body,error:body.error,...summary(current)});};
const dryRun=async(args,env)=>{
 const current=await readLiveProfile(env),response=await publishProfile(env,{...command(args),dryRun:true});
 if(!response.ok)return refusalOf(response,current);
 const body=await response.json();
 return Response.json({...body,...summary(current),scope:current?args.changeImpact?.scope??null:null,recalculation:{state:'unknown'}});
};
// Proof that exactly this body was published: the current version or one of its lineage links carries the same number, profile hash and change impact.
const published=async(args,current)=>{
 if(!current)return false;
 const hash=await contentHash(args.profile),impact=JSON.stringify(canonical(args.changeImpact??null));
 return [current,...(current.lineage||[])].some(link=>link.version===args.profileVersion&&link.profileHash===hash&&JSON.stringify(canonical(link.changeImpact??null))===impact);
};
// The preview step only: the reach of the publication over the current predictions. The confirm and run steps do not count (nothing of the count is pinned).
const previewRead=async(args,env)=>{
 const response=await dryRun(args,env),body=await response.json();
 const waiting=['selective_requires_owner_approval','approval_mismatch'].includes(body.refusal);
 if(!response.ok&&!waiting)return Response.json(body,{status:response.status});
 const current=await readLiveProfile(env);
 return Response.json({...body,recalculation:await profilePublicationImpact(env,current,{version:args.profileVersion,profile:args.profile,changeImpact:args.changeImpact})},{status:response.status});
};
const done=(outcome,current,args,extra={})=>Response.json({ok:true,outcome,version:args.profileVersion,...summary(current),...extra});

mcpAdminAction({
 name:'taste_profile_publish',summary:'publish a new Taste Profile version (read taste_profile first; changeImpact is needed after the first version; expectedProfileVersion is the current version, 0 when none)',
 properties,
 preview:{required:['profile','profileVersion'],optional:['changeImpact'],read:previewRead},
 confirm:{required:['profile','profileVersion','expectedProfileVersion'],optional:['changeImpact']},
 capability:{id:'taste_profile_publish',version:1,subjectKinds:['taste_profile'],healthActionCode:'taste_profile_publish',budget:{maxRecords:1,maxWritesPerRecord:3},compensation:{kind:'manual'}},
 async observe(args,env){
  const response=await dryRun(args,env);
  if(!response.ok)return response;
  const details=await response.json();
  if(details.currentVersion!==args.expectedProfileVersion)return refuse('stale_version',409,{currentVersion:details.currentVersion,currentProfileHash:details.currentProfileHash});
  const pin=[details.currentVersion,details.currentProfileHash,details.version,details.profileHash,details.declarationSha256];
  return {pin:'profile.'+(await adminDigest(JSON.stringify(pin))).slice(0,32),subject:{kind:'taste_profile',id:'current'},records:[{id:'current',version:await adminDigest(JSON.stringify(pin.slice(0,2)))}],details};
 },
 // The framework's execution mark: the only proof that THIS confirmation ran.
 applied:stored=>Boolean(stored.executedAt),
 async run(confirmation,env,stored){
  const args=stored.args,before=await readLiveProfile(env);
  if(await published(args,before)){
   // A lost answer. When this is still the current version the publisher records a missing publication event and refuses the version itself; nothing else is written.
   if(before.version===args.profileVersion)await publishProfile(env,command(args));
   return done('already_published',before,args);
  }
  if((before?.version??0)!==args.expectedProfileVersion)return refuse('stale_version',409,summary(before));
  const response=await publishProfile(env,command(args));
  if(!response.ok){
   // A concurrent run of the same publication won the compare-and-swap.
   const after=await readLiveProfile(env);
   return await published(args,after)?done('already_published',after,args):refusalOf(response,after);
  }
  const value=await response.json();
  return done('applied',value,args,{updatedAt:value.updatedAt,...(value.publicationEvent?{publicationEvent:value.publicationEvent}:{})});
 },
 async readback(confirmation,env){
  const current=await readLiveProfile(env);
  return current?Response.json({version:current.version,profileHash:current.profileHash,updatedAt:current.updatedAt}):refuse('not_found',404);
 },
});
