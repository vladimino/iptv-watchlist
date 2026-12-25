// AIR-1125 (ADR 0294): favourite channels on /mcp/site: the read tool favourite_channels_get and the action channel_favourite of admin_preview / admin_execute. Both call the
// service of /api/channel-favourites (src/channel-favourites.js); there is no second writer. An unreadable list is refused as unknown, never answered as empty or "not favourite".
const PAGE_DEFAULT=100,PAGE_MAX=200;
const UNAVAILABLE='channel_favourites_unavailable';
const reply=payload=>({result:{content:[{type:'text',text:JSON.stringify(payload)}],structuredContent:payload}});
const toolRefusal=(reason,extra={})=>({result:{...reply({error:reason,...extra}).result,isError:true}});
const refuse=(refusal,status=409,extra={})=>Response.json({error:refusal,refusal,...extra},{status});

const list=async env=>{try{return await ChannelFavourites.listChannelFavourites(env);}catch{return null;}};
// Names and programme presence for display; a fact that cannot be read is null, never "absent".
const labels=async(env,ids)=>{try{return await GuideRoute.guideChannelLabels(env,ids);}catch{return new Map(ids.map(id=>[id,{name:null,inProgramme:null}]));}};
const membership=async(env,channelId)=>{
 const items=await list(env);
 if(!items)return {error:refuse(UNAVAILABLE,503)};
 const found=items.find(item=>item.channelId===channelId);
 return {state:{channelId,favourite:!!found,addedAt:found?.addedAt??null}};
};
const view=async(env,state)=>({...state,...(await labels(env,[state.channelId])).get(state.channelId)});

async function favouritesGet(args,{env}){
 const limit=args.limit??PAGE_DEFAULT;
 if(!Number.isInteger(limit)||limit<1||limit>PAGE_MAX)return toolRefusal('invalid_arguments',{message:'limit must be an integer from 1 to '+PAGE_MAX});
 let after=null;
 if(args.cursor!==undefined){
  try{after=JSON.parse(args.cursor);}catch{}
  if(!Array.isArray(after)||after.length!==2||after.some(part=>typeof part!=='string'))return toolRefusal('invalid_arguments',{message:'cursor is not valid'});
 }
 const items=await list(env);
 if(!items)return toolRefusal(UNAVAILABLE);
 // The list is ordered by (addedAt, channelId); `after` is the last row of the previous page.
 const rest=after?items.filter(item=>item.addedAt>after[0]||item.addedAt===after[0]&&item.channelId>after[1]):items,page=rest.slice(0,limit),last=page[page.length-1];
 const named=await labels(env,page.map(item=>item.channelId));
 return reply({total:items.length,channels:page.map(item=>({...item,...named.get(item.channelId)})),nextCursor:rest.length>page.length?JSON.stringify([last.addedAt,last.channelId]):null});
}

mcpPublish('/mcp/site',{instructions:'favourite_channels_get lists the favourite channels; change them with the admin action channel_favourite.',tools:[
 {definition:{name:'favourite_channels_get',title:'Favourite channels',description:'The owner\'s favourite channels in the order they were added, with the channel name and whether the current programme has shows on it (null means unknown). At most '+PAGE_MAX+' a page.',
   inputSchema:{type:'object',properties:{limit:{type:'integer'},cursor:{type:'string'}},additionalProperties:false},annotations:MCP_READ},handler:favouritesGet},
]});

mcpAdminAction({
 name:'channel_favourite',summary:'add one channel to the favourites or remove it (channelId is the channel id of programme_search); preview reads the current membership, the target favouriteOperation "add" or "remove" is given at confirm',
 properties:{channelId:{type:'string',minLength:1,maxLength:200},favouriteOperation:{type:'string',enum:['add','remove']}},
 preview:{required:['channelId'],async read({channelId},env){
  if(!ChannelFavourites.validFavouriteChannelId(channelId))return refuse('invalid_channel',400);
  const {error,state}=await membership(env,channelId);
  return error||Response.json(await view(env,state));
 }},
 confirm:{required:['channelId','favouriteOperation']},
 capability:{id:'channel_favourite',version:1,subjectKinds:['channel_favourite'],healthActionCode:'channel_favourite',budget:{maxRecords:1,maxWritesPerRecord:1},compensation:{kind:'manual'}},
 async observe({channelId,favouriteOperation},env){
  if(!ChannelFavourites.validFavouriteChannelId(channelId))return refuse('invalid_channel',400);
  const {error,state}=await membership(env,channelId);
  if(error)return error;
  if(state.favourite===(favouriteOperation==='add'))return refuse('no_change',409,{state});
  const digest=await adminDigest(JSON.stringify([channelId,favouriteOperation,state.addedAt]));
  return {pin:'favourite.'+digest.slice(0,32),subject:{kind:'channel_favourite',id:channelId},records:[{id:channelId,version:digest}],details:await view(env,state),state};
 },
 // Only the framework's own execution mark proves this confirmation ran: a replay of it answers without a second write.
 applied:stored=>Boolean(stored.executedAt),
 async run(confirmation,env,stored){
  if(stored.executedAt)return Response.json({ok:true,outcome:'applied',replayed:true});
  const {channelId,favouriteOperation}=stored.args,favourite=favouriteOperation==='add';
  const {error,state}=await membership(env,channelId);
  if(error)return error;
  // Already there (a lost reply, or the site did it): the set-state holds, nothing is written. Removed and added again since the confirmation: refused.
  if(state.favourite===favourite)return Response.json({ok:true,outcome:'noop',...state});
  if(state.addedAt!==stored.state.addedAt)return refuse('stale_state',409,{state});
  try{return Response.json({ok:true,outcome:'applied',...await ChannelFavourites.setChannelFavourite(env,channelId,favourite)});}
  catch{return refuse(UNAVAILABLE,503,{state:'unknown'});}
 },
 async readback(confirmation,env,stored){
  const {error,state}=await membership(env,stored.args.channelId);
  return error||Response.json(state);
 },
});
