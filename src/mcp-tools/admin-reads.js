// AIR-1088 (ADR 0293, ADR 0273): `admin_inventory` and `admin_settings` on /mcp/site. Each view is the admin read handler of the same facts, called in process with a synthetic request
// (no network, no browser route check is involved in these GET handlers): one projection for Admin and MCP, so there is no second read model and nothing is written. Versions, revisions and
// pins that a later action needs are passed through as the handler answers them. Previews and execution are not here (AIR-1089).
const ADMIN_MCP_MAX_BYTES=512*1024;
const ADMIN_MCP_ORIGIN='https://iptv.internal';

const adminMcpGet=(route,path,env,params)=>{
 const url=new URL('/api/admin/'+path,ADMIN_MCP_ORIGIN);
 for(const [name,value] of Object.entries(params||{}))for(const item of Array.isArray(value)?value:[value])url.searchParams.append(name,String(item));
 return route(new Request(url),env,url);
};
const adminMcpSegment=value=>encodeURIComponent(value);

// view -> {required, optional, read(args without view, env)}. An argument a view does not name is refused; its value is validated by the handler exactly as for Admin.
const adminMcpList=(route,path)=>({optional:[],read:(args,env)=>adminMcpGet(route(),path,env,args)});
const ADMIN_MCP_VIEWS={
 overview:{optional:['population'],read:(args,env)=>adminMcpGet(adminReadRoute,'overview',env,args)},
 health:adminMcpList(()=>adminHealthRoute,'health'),
 film_queue:{required:['queue'],optional:['population','q','limit','cursor'],read:(args,env)=>adminMcpGet(adminReadRoute,'films',env,args)},
 person_queue:{required:['queue'],optional:['population','q','limit','cursor'],read:(args,env)=>adminMcpGet(adminReadRoute,'people',env,args)},
 film_search:{required:['q'],optional:['limit','cursor'],read:(args,env)=>adminMcpGet(adminReadRoute,'film-search',env,args)},
 film:{required:['id'],optional:[],read:({id},env)=>adminMcpGet(adminReadRoute,'film-id/'+adminMcpSegment(id),env)},
 film_record:{required:['id'],optional:[],read:({id},env)=>adminMcpGet(adminReadRoute,'films/'+adminMcpSegment(id),env)},
 film_metadata:{required:['id'],optional:['cursor'],read:({id,...params},env)=>adminMcpGet(adminFilmMetadataRoute,'films/'+adminMcpSegment(id)+'/metadata',env,params)},
 person_search:{required:['q'],optional:['limit','cursor'],read:(args,env)=>adminMcpGet(adminReadRoute,'person-search',env,args)},
 person:{required:['id'],optional:[],read:({id},env)=>adminMcpGet(adminReadRoute,'person-id/'+adminMcpSegment(id),env)},
 person_record:{required:['id'],optional:[],read:({id},env)=>adminMcpGet(adminReadRoute,'people/'+adminMcpSegment(id),env)},
 person_filmography:{required:['id'],optional:['limit','cursor'],read:({id,...params},env)=>adminMcpGet(adminReadRoute,'person-id/'+adminMcpSegment(id)+'/filmography',env,params)},
 identity_work:{optional:['type','disposition','include','archive','q','limit','cursor'],read:(args,env)=>adminMcpGet(adminIdentityWorkRoute,'identity-work',env,args)},
 limbo:{optional:['kind','subsystem','cause','causes','age','attention','limit','cursor'],read:(args,env)=>adminMcpGet(adminLimboRoute,'limbo',env,args)},
 discovery_recovery:{required:['key'],optional:['pin'],read:(args,env)=>adminMcpGet(adminDiscoveryRecoveryRoute,'discovery-recovery',env,args)},
 discovery_receipt:{required:['idempotencyKey'],optional:[],read:(args,env)=>adminMcpGet(adminDiscoveryReconsiderRoute,'discovery-recovery/receipt',env,args)},
 identity_receipt:{required:['idempotencyKey'],optional:[],read:(args,env)=>adminMcpGet(adminDiscoveryReconsiderRoute,'discovery-recovery/identity-receipt',env,args)},
 group_receipt:{required:['groupKey'],optional:[],read:(args,env)=>adminMcpGet(adminDiscoveryReconsiderRoute,'discovery-recovery/group-receipt',env,args)},
 prediction_recovery:{required:['id'],optional:['pin'],read:({id,...params},env)=>adminMcpGet(adminPredictionRecoveryRoute,'prediction-recovery',env,{film:id,...params})},
 prediction_recovery_cohort:{required:['id'],optional:[],read:(args,env)=>adminMcpGet(adminPredictionRecoveryIntentRoute,'prediction-recovery-intent/cohort',env,args)},
 posters:adminMcpList(()=>adminPostersRoute,'posters'),
 channels:{optional:['q','category','policy','source','queue','offset','limit'],read:(args,env)=>adminMcpGet(adminChannelsRoute,'channels',env,args)},
 // The status read of the Letterboxd archive identity step. The handler takes a JSON body, so it gets one; it answers `writes:false` and reads one candidate document.
 letterboxd_identity_status:{required:['archiveSha256'],optional:[],read:(args,env)=>lbaBucket(env)
  ?lbaIdentityStatus(new Request(ADMIN_MCP_ORIGIN,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(args)}),env)
  :Response.json({error:'storage_unavailable'},{status:503})},
};

const adminMcpText=max=>({type:'string',minLength:1,maxLength:max});
const ADMIN_MCP_PROPERTIES={
 view:{type:'string',enum:Object.keys(ADMIN_MCP_VIEWS)},
 id:adminMcpText(200),q:adminMcpText(200),queue:adminMcpText(60),population:{type:'string',enum:['programme','all']},
 limit:{type:'integer',minimum:1,maximum:100},offset:{type:'integer',minimum:0,maximum:1000000},cursor:adminMcpText(8000),pin:adminMcpText(2000),
 type:adminMcpText(60),disposition:adminMcpText(60),include:adminMcpText(20),archive:adminMcpText(64),archiveSha256:adminMcpText(64),
 kind:adminMcpText(60),subsystem:adminMcpText(60),cause:adminMcpText(100),causes:{type:'array',maxItems:40,items:adminMcpText(100)},age:{type:'integer',minimum:0,maximum:999},attention:adminMcpText(10),
 key:adminMcpText(600),idempotencyKey:adminMcpText(100),groupKey:adminMcpText(200),category:adminMcpText(160),policy:adminMcpText(40),source:adminMcpText(100),
};

// -> the refusal text, or null. A closed type check of each value, then the view's own argument list.
function adminMcpRefusal(args){
 const view=typeof args.view==='string'&&Object.hasOwn(ADMIN_MCP_VIEWS,args.view)?ADMIN_MCP_VIEWS[args.view]:null;
 if(!view)return '"view" must be one of '+Object.keys(ADMIN_MCP_VIEWS).join(', ')+'.';
 const required=view.required||[],allowed=['view',...required,...view.optional];
 const extra=Object.keys(args).find(name=>!allowed.includes(name));
 if(extra!==undefined)return 'view "'+args.view+'" accepts only '+allowed.join(', ')+'.';
 const missing=required.find(name=>args[name]===undefined);
 if(missing)return 'view "'+args.view+'" requires "'+missing+'".';
 const fits=(schema,value)=>schema.type==='integer'?Number.isInteger(value)&&value>=schema.minimum&&value<=schema.maximum
  :schema.type==='array'?Array.isArray(value)&&value.length<=schema.maxItems&&value.every(item=>fits(schema.items,item))
  :typeof value==='string'&&(schema.enum?schema.enum.includes(value):value.length>=schema.minLength&&value.length<=schema.maxLength);
 const invalid=Object.keys(args).find(name=>name!=='view'&&!fits(ADMIN_MCP_PROPERTIES[name],args[name]));
 return invalid===undefined?null:'"'+invalid+'" has the wrong type or is out of bounds.';
}

// The handler's answer as a tool result, refused whole (never cut) above the byte limit.
async function adminMcpAnswer(read){
 // A handler that throws is a fixed code: the exception text is never returned.
 const answered=await mcpDomain(async()=>{try{return await read();}catch{return Response.json({error:'admin_read_failed'},{status:503});}});
 const text=answered.result?.content?.[0]?.text||'';
 if(new TextEncoder().encode(text).byteLength<=ADMIN_MCP_MAX_BYTES)return answered;
 return {result:mcpToolError('response_too_large: the answer exceeds '+ADMIN_MCP_MAX_BYTES+' bytes. Ask for a smaller limit or a narrower view.')};
}

const adminMcpAnnotations={readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:false};
mcpPublish('/mcp/site',{
 instructions:'admin_inventory and admin_settings read the Admin pages\' own answers and write nothing; a null count or an unavailable reason means unknown, never zero.',
 tools:[
  {definition:{name:'admin_inventory',title:'Admin inventory',description:'One bounded, read-only Admin read, chosen by "view": overview, health (Data Health), film_queue, person_queue, film_search, film, film_record, film_metadata, person_search, person, person_record, person_filmography, identity_work, limbo, discovery_recovery, discovery_receipt, identity_receipt, group_receipt, prediction_recovery (id = Film), prediction_recovery_cohort (id = cohort), posters, channels, letterboxd_identity_status. Lists are paged by the server (cursor or offset). Versions, revisions and pins are returned as they are.',
   inputSchema:{type:'object',properties:ADMIN_MCP_PROPERTIES,required:['view'],additionalProperties:false},annotations:adminMcpAnnotations},
   handler:async(args,{env})=>{
    const refusal=adminMcpRefusal(args);
    if(refusal)return {result:mcpToolError(refusal)};
    const {view,...rest}=args;
    return adminMcpAnswer(()=>ADMIN_MCP_VIEWS[view].read(rest,env));
   }},
  {definition:{name:'admin_settings',title:'Admin settings',description:'The effective Admin settings (Catalog Enrichment control, its scopes, due and attention counts), as /api/admin/settings answers. Read-only.',
   inputSchema:{type:'object',properties:{},additionalProperties:false},annotations:adminMcpAnnotations},
   handler:(args,{env})=>adminMcpAnswer(()=>adminMcpGet(adminSettingsRoute,'settings',env))},
 ],
});
