// AIR-1276 (ADR 0320): `limb_read` on /mcp/site. Each view is the «Лимб» page's own GET handler (src/admin/limb-stuck.js), called in process: the same selection,
// cursor, candidates and decision hash as the browser, and nothing is written. Only `candidates` calls TMDB, and only for the one key asked.
const LIMB_MCP_MAX_BYTES=512*1024;
const LIMB_MCP_VIEWS={
 stuck:{path:'stuck',required:[],optional:['after']},
 candidates:{path:'candidates',required:['key'],optional:['q']},
 not_film:{path:'not-film',required:[],optional:['after']},
 answers:{path:'answers',required:[],optional:['after']},
};
const LIMB_MCP_PROPERTIES={view:{type:'string',enum:Object.keys(LIMB_MCP_VIEWS)},key:{type:'string',minLength:1,maxLength:600},q:{type:'string',minLength:1,maxLength:200},after:{type:'string',minLength:1,maxLength:600}};

// The page reads «Мои ответы» whole; a tool answer is bounded, so it is handed out in slices. `after` is the number of rows already read.
const LIMB_MCP_ANSWERS=500;
function limbMcpAnswersPage(body,after){
 const from=/^\d{1,6}$/.test(after??'')?Number(after):0,end=from+LIMB_MCP_ANSWERS;
 return Response.json({...body,answers:body.answers.slice(from,end),next:end<body.answers.length?String(end):null});
}

async function limbMcpRead(args,env){
 const view=Object.hasOwn(LIMB_MCP_VIEWS,args.view??'')?LIMB_MCP_VIEWS[args.view]:null;
 if(!view)return {result:mcpToolError('"view" must be one of '+Object.keys(LIMB_MCP_VIEWS).join(', ')+'.')};
 const allowed=['view',...view.required,...view.optional];
 if(Object.keys(args).some(name=>!allowed.includes(name))||view.required.some(name=>args[name]===undefined))return {result:mcpToolError('view "'+args.view+'" accepts only '+allowed.join(', ')+(view.required.length?' and requires '+view.required.join(', '):'')+'.')};
 const invalid=Object.keys(args).find(name=>name!=='view'&&!(typeof args[name]==='string'&&args[name].length>=1&&args[name].length<=LIMB_MCP_PROPERTIES[name].maxLength));
 if(invalid!==undefined)return {result:mcpToolError('"'+invalid+'" has the wrong type or is out of bounds.')};
 const url=new URL('/api/admin/limb/'+view.path,'https://iptv.internal');
 for(const name of view.optional.concat(view.required))if(args[name]!==undefined)url.searchParams.set(name,args[name]);
 const answered=await mcpDomain(async()=>{try{
  const response=await adminLimbRoute(new Request(url),env,url);
  return args.view==='answers'&&response.ok?limbMcpAnswersPage(await response.json(),args.after):response;
 }catch{return Response.json({error:'admin_read_failed'},{status:503});}});
 if(new TextEncoder().encode(answered.result?.content?.[0]?.text||'').byteLength<=LIMB_MCP_MAX_BYTES)return answered;
 return {result:mcpToolError('response_too_large: the answer exceeds '+LIMB_MCP_MAX_BYTES+' bytes.')};
}

mcpPublish('/mcp/site',{
 instructions:'limb_read reads the «Лимб» queue of unidentified programme records and the TMDB choices for one of them. To resolve several: read candidates one key at a time, show the owner the exact list of key and movie, and run admin_execute only for the approved entries, one key per confirmation; after a lost reply repeat the same call, and stop on an unknown outcome or an EPG pause.',
 tools:[
  {definition:{name:'limb_read',title:'Limb queue and choices',description:'Read-only. view stuck: one window of unresolved records with a reason group (ready = the known movie is in the catalogue; a record whose title, year and length agree with a film removed from the catalogue is left out until the film is restored); follow "next" through "after" until it is null, also past an empty page. view candidates (key; q = other title, "title year" or a TMDB movie link): the programme facts, up to 6 TMDB movies with refusal (null = accepted as is), decisionHash, onlyCurrent, current; this view calls TMDB. view not_film: records marked «не фильм». view answers: the owner\'s standing answers with requestId, 500 a page ("next" through "after"). To write, use admin_preview and admin_execute: discovery_identity_correct, discovery_not_film, discovery_identity_revoke, discovery_added_film_remove. A refusal year_conflict, year_unknown, film_year_unknown or identity_ambiguous needs manualChoice true; film_absent needs addFilm true; film_removed means the owner removed that film, so it cannot be assigned until it is restored.',
   inputSchema:{type:'object',properties:LIMB_MCP_PROPERTIES,required:['view'],additionalProperties:false},annotations:{readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:true}},
   handler:(args,{env})=>limbMcpRead(args,env)},
 ],
});
