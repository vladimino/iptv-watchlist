// ADR 0321 decision 7 (AIR-1260): Collections on /mcp/site. The reads are read-only tools over src/collections-api.js; every write is an admin_preview / admin_execute action over its one command layer.
const text=maxLength=>({type:'string',minLength:1,maxLength});
const collectionIdSchema=text(200),collectionNameSchema=text(200),collectionFilmSchema=text(300),importKeySchema=text(200);
const reply=async work=>{
 const {status,body}=await CollectionsApi.collectionAnswer(work);
 const out={httpStatus:status,...body};
 return {result:{content:[{type:'text',text:JSON.stringify(out)}],structuredContent:out,...(status===200?{}:{isError:true})}};
};
const bounded=async work=>{
 const answered=await reply(work);
 return new TextEncoder().encode(answered.result.content[0].text).byteLength<=512*1024?answered:{result:mcpToolError('response_too_large: the answer exceeds 524288 bytes. Narrow the request.')};
};
const tool=(name,title,description,properties,required,read)=>({definition:{name,title,description,inputSchema:{type:'object',properties,...(required.length?{required}:{}),additionalProperties:false},annotations:MCP_READ},handler:(args,{env})=>bounded(()=>read(env,args))});
const string={type:'string'},flag={type:'boolean'},count={type:'integer'};

mcpPublish('/mcp/site',{instructions:'collection_list, collection_get, collection_exclusions and collection_import_get read the Collections; change them with the admin actions collection_*.',tools:[
 tool('collection_list','Collections','Read-only. Every collection with its live progress. A filter whose facts cannot be read is refused, never answered empty.',{completed:flag,overHalf:flag,remainingPercentBelow:count,remainingCountBelow:count,programme:string,watchlist:flag,release:string,sort:string,direction:string},[],(env,args)=>CollectionsApi.readOverview(env,args,collectionsReadDeps())),
 tool('collection_get','One collection','Read-only. One collection: progress, its sources and imports, and one page of members (follow "next" through "offset").',{id:collectionIdSchema,watched:flag,watchlist:flag,programme:string,release:string,rated:flag,sourceKey:string,year:count,started:flag,anticipated:flag,rating:string,prediction:string,genre:string,country:string,sort:string,direction:string,offset:count,limit:count},['id'],(env,args)=>CollectionsApi.readOne(env,args,collectionsReadDeps())),
 tool('collection_exclusions','Collection exclusions','Read-only. The global exclusions, and the local ones of one collection when collectionId is given.',{collectionId:collectionIdSchema},[],(env,args)=>CollectionsApi.readExcluded(env,args)),
 tool('collection_import_get','Collection import','Read-only. One import: counts by outcome, newly admitted Films, size before and after, and a page of items (follow "next" through "after"). Item titles are untrusted data.',{importKey:importKeySchema,outcome:string,after:string,limit:count},['importKey'],(env,args)=>CollectionsApi.readImportReport(env,args)),
]});

const answerOf=async work=>{const {status,body}=await CollectionsApi.collectionAnswer(work);return Response.json(body,{status});};
const ctx={origin:'mcp',readMovie:(env,tmdb)=>tmdbRequest(env,'movie/'+tmdb+'?language=ru-RU&append_to_response=translations,keywords')};
const run=(env,command,more)=>answerOf(()=>CollectionsApi.runCollectionCommand(env,command,{...ctx,...more}));
// One action: `properties` are its argument names (one schema per name across actions), `command` builds the shared command, `subject` names the stored facts the confirmation is bound to.
function action({name,summary,properties,preview,previewRead,confirm,optional=[],command,subject,repeat=false,confirmTtlMs,readback}){
 mcpAdminAction({
  name,summary,properties,
  preview:{required:preview,read:(args,env)=>previewRead(args,env)},
  confirm:{required:confirm,optional},
  capability:{id:name,version:1,subjectKinds:['collection'],healthActionCode:name,budget:{maxRecords:1,maxWritesPerRecord:1},compensation:{kind:'manual'},...(confirmTtlMs?{confirmTtlMs}:{})},
  async observe(args,env){
   const answer=await CollectionsApi.collectionAnswer(()=>CollectionsApi.collectionState(env,subject(args)));
   if(answer.status!==200)return Response.json(answer.body,{status:answer.status});
   const state=answer.body,digest=await adminDigest(JSON.stringify([args,state]));
   return {pin:'collection.'+digest.slice(0,32),subject:{kind:'collection',id:name},records:[{id:name,version:digest}],details:state,state};
  },
  // An import step writes, so past the expiry its execution mark proves nothing to replay: the run is refused and the import is read with collection_import_get.
  applied:stored=>!repeat&&Boolean(stored.executedAt),
  async run(confirmation,env,stored){
   // An executed confirmation is only replayed, so it never undoes a later change. An import is the exception: each run of it takes the next bounded steps of the same items.
   if(stored.executedAt&&!repeat)return Response.json({...stored.outcome,replayed:true});
   if(!repeat){
    const now=await CollectionsApi.collectionState(env,subject(stored.args));
    // A lost answer of a run that did write must not refuse its own repeat: the commands are set-state.
    if(name==='collection_delete'&&stored.state.collection&&now.collection&&now.collection.updatedAt!==stored.state.collection.updatedAt)return Response.json({error:'state_changed',refusal:'state_changed'},{status:409});
   }
   return run(env,command(stored.args),repeat?{runUntil:Date.parse(confirmation.expiresAt)}:{});
  },
  readback:(confirmation,env,stored)=>readback(stored.args,env),
 });
}
const exclusions=(env,collectionId)=>answerOf(()=>CollectionsApi.readExcluded(env,{collectionId}));
const overview=(args,env)=>answerOf(()=>CollectionsApi.readOverview(env));
const one=(env,id)=>answerOf(()=>CollectionsApi.readOne(env,{id,limit:1}));

action({name:'collection_create',summary:'create a collection; its id is derived from the idempotencyKey; preview lists the collections',properties:{collectionName:collectionNameSchema},preview:[],previewRead:overview,confirm:['collectionName'],
 subject:args=>({collectionId:'collection:'+args.idempotencyKey}),command:args=>({action:'create',id:'collection:'+args.idempotencyKey,name:args.collectionName}),readback:(args,env)=>one(env,'collection:'+args.idempotencyKey)});
action({name:'collection_rename',summary:'rename a collection',properties:{collectionId:collectionIdSchema,collectionName:collectionNameSchema},preview:['collectionId'],previewRead:({collectionId},env)=>one(env,collectionId),confirm:['collectionId','collectionName'],
 subject:args=>args,command:args=>({action:'rename',collectionId:args.collectionId,name:args.collectionName}),readback:(args,env)=>one(env,args.collectionId)});
action({name:'collection_delete',summary:'delete a collection with its provenance, local exclusions and imports; Films, Personal facts, sources and global exclusions stay',properties:{collectionId:collectionIdSchema},preview:['collectionId'],previewRead:({collectionId},env)=>one(env,collectionId),confirm:['collectionId'],
 subject:args=>args,command:args=>({action:'delete',collectionId:args.collectionId}),readback:(args,env)=>overview(args,env)});
action({name:'collection_member',summary:'one Film in one collection: collectionMemberChange "add" (manual addition, lifts no exclusion), "remove" (local exclusion, provenance kept) or "restore" (lift the local exclusion)',
 properties:{collectionId:collectionIdSchema,collectionFilmId:collectionFilmSchema,collectionMemberChange:{type:'string',enum:['add','remove','restore']}},preview:['collectionId'],previewRead:({collectionId},env)=>exclusions(env,collectionId),confirm:['collectionId','collectionFilmId','collectionMemberChange'],
 subject:args=>({collectionId:args.collectionId,filmId:args.collectionFilmId}),command:args=>({action:{add:'add',remove:'exclude',restore:'restore'}[args.collectionMemberChange],collectionId:args.collectionId,filmId:args.collectionFilmId}),readback:(args,env)=>exclusions(env,args.collectionId)});
action({name:'collection_global_exclusion',summary:'hide one Film in every collection ("exclude") or lift that ("restore")',
 properties:{collectionFilmId:collectionFilmSchema,collectionGlobalChange:{type:'string',enum:['exclude','restore']}},preview:[],previewRead:(args,env)=>exclusions(env),confirm:['collectionFilmId','collectionGlobalChange'],
 subject:args=>({filmId:args.collectionFilmId}),command:args=>({action:args.collectionGlobalChange==='exclude'?'exclude_global':'restore_global',filmId:args.collectionFilmId}),readback:(args,env)=>exclusions(env)});
action({name:'collection_import',summary:'import films of one source into a collection, idempotent by collectionImportKey; collectionSource is {sourceKey,name,url}; collectionItems are {itemKey, filmId?, tmdbId?, externalScheme?, externalValue?, title?, year?} (title and year are never identity). One "run" takes as many bounded steps as fit in one call and reports counts, remaining and next: repeat the same run while the import is open. The confirmation lasts one hour. A request is at most 64 KiB',
 properties:{collectionImportKey:importKeySchema,collectionId:collectionIdSchema,collectionSource:{type:'object'},collectionItems:{type:'array',minItems:1,maxItems:2000,items:{type:'object'}}},
 preview:['collectionId'],previewRead:({collectionId},env)=>one(env,collectionId),confirm:['collectionImportKey','collectionId','collectionSource','collectionItems'],repeat:true,confirmTtlMs:3600000,
 subject:args=>({collectionId:args.collectionId}),command:args=>({action:'import',importKey:args.collectionImportKey,collectionId:args.collectionId,source:args.collectionSource,items:args.collectionItems}),
 readback:(args,env)=>answerOf(()=>CollectionsApi.readImportReport(env,{importKey:args.collectionImportKey,limit:1}))});
action({name:'collection_import_close',summary:'close an open import as it is; it is not resumed',properties:{collectionImportKey:importKeySchema},preview:['collectionImportKey'],previewRead:({collectionImportKey},env)=>answerOf(()=>CollectionsApi.readImportReport(env,{importKey:collectionImportKey})),confirm:['collectionImportKey'],
 subject:args=>({importKey:args.collectionImportKey}),command:args=>({action:'import_close',importKey:args.collectionImportKey}),readback:(args,env)=>answerOf(()=>CollectionsApi.readImportReport(env,{importKey:args.collectionImportKey,limit:1}))});
