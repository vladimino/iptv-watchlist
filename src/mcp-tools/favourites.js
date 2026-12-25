// AIR-1125 (ADR 0294): favourite channels on /mcp/site: the read tool favourite_channels_get and the action channel_favourite (a list of channels, all or nothing) of admin_preview /
// admin_execute. Both call the
// service of /api/channel-favourites (src/channel-favourites.js); there is no second writer. An unreadable list is refused as unknown, never answered as empty or "not favourite".
const PAGE_DEFAULT=100,PAGE_MAX=200;
const UNAVAILABLE='channel_favourites_unavailable';
const reply=payload=>({result:{content:[{type:'text',text:JSON.stringify(payload)}],structuredContent:payload}});
const toolRefusal=(reason,extra={})=>({result:{...reply({error:reason,...extra}).result,isError:true}});
const refuse=(refusal,status=409,extra={})=>Response.json({error:refusal,refusal,...extra},{status});

const list=async env=>{try{return await ChannelFavourites.listChannelFavourites(env);}catch{return null;}};
// Names and programme presence for display; a fact that cannot be read is null, never "absent".
const labels=async(env,ids)=>{try{return await GuideRoute.guideChannelLabels(env,ids);}catch{return new Map(ids.map(id=>[id,{name:null,inProgramme:null}]));}};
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

// The answer must stay under the 512 KiB cap with 200 channels of the longest ids, or a successful write would look failed: a row carries a name cut to 80 characters,
// the run answer and its readback carry no names, and the confirmation pins ONE digest of the whole list.
const NAME_SHOWN=80;
const shownName=name=>name&&name.length>NAME_SHOWN?name.slice(0,NAME_SHOWN)+'…':name;
// -> {states:[{channelId,favourite,addedAt}] in the asked order} or {error}.
const memberships=async(env,channelIds)=>{
 const invalid=channelIds.filter(channelId=>!ChannelFavourites.validFavouriteChannelId(channelId));
 if(invalid.length)return {error:refuse('invalid_channel',400,{channelIds:invalid})};
 const repeated=channelIds.filter((channelId,index)=>channelIds.indexOf(channelId)!==index);
 if(repeated.length)return {error:refuse('duplicate_channel',400,{channelIds:repeated})};
 const items=await list(env);
 if(!items)return {error:refuse(UNAVAILABLE,503)};
 const added=new Map(items.map(item=>[item.channelId,item.addedAt]));
 return {states:channelIds.map(channelId=>({channelId,favourite:added.has(channelId),addedAt:added.get(channelId)??null}))};
};
const favouriteRows=async(env,states)=>{
 const names=await labels(env,states.map(state=>state.channelId));
 return states.map(state=>{const label=names.get(state.channelId);return {...state,name:shownName(label.name),inProgramme:label.inProgramme};});
};
// -> {changes:[{channelId,favourite}]} or {error}. The entry keys are closed here: the argument check of the framework does not look inside an entry.
const favouriteChanges=entries=>{
 const changes=[];
 for(const entry of entries){
  if(Object.keys(entry).sort().join(',')!=='channelId,value'||typeof entry.channelId!=='string'||entry.value!=='add'&&entry.value!=='remove')return {error:refuse('invalid_change',400)};
  changes.push({channelId:entry.channelId,favourite:entry.value==='add'});
 }
 return {changes};
};
const favouriteSplit=(changes,states)=>{
 const changed=changes.filter((change,index)=>states[index].favourite!==change.favourite).map(change=>change.channelId),set=new Set(changed);
 return {changedChannelIds:changed,unchangedChannelIds:changes.map(change=>change.channelId).filter(channelId=>!set.has(channelId))};
};

mcpAdminAction({
 name:'channel_favourite',summary:'add up to '+MCP_ADMIN_CHANNEL_LIST_MAX+' channels to the favourites or remove them, all or nothing (channelIds are channel ids of programme_search); preview reads the current memberships, confirm takes changes [{channelId, value "add" or "remove"}]',
 properties:{channelIds:mcpAdminChannelIds,changes:mcpAdminChannelChanges},
 preview:{required:['channelIds'],async read({channelIds},env){
  const {error,states}=await memberships(env,channelIds);
  return error||Response.json({channels:await favouriteRows(env,states)});
 }},
 confirm:{required:['changes']},
 capability:{id:'channel_favourite',version:2,subjectKinds:['channel_favourite'],healthActionCode:'channel_favourite',budget:{maxRecords:1,maxWritesPerRecord:1},compensation:{kind:'manual'}},
 async observe({changes:entries},env){
  const input=favouriteChanges(entries);
  if(input.error)return input.error;
  const {error,states}=await memberships(env,input.changes.map(change=>change.channelId));
  if(error)return error;
  const held=states.map(state=>state.addedAt),digest=await adminDigest(JSON.stringify([input.changes,held]));
  return {pin:'favourite.'+digest.slice(0,32),subject:{kind:'channel_favourite',id:'channels'},records:[{id:'channels',version:digest}],
   details:{channels:await favouriteRows(env,states),...favouriteSplit(input.changes,states)},state:held};
 },
 // Only the framework's own execution mark proves this confirmation ran: a replay of it answers without a second write.
 applied:stored=>Boolean(stored.executedAt),
 async run(confirmation,env,stored){
  // A confirmation of the earlier single-channel contract has no list; it expires within ten minutes of the deploy.
  if(!stored.args.changes)return refuse('confirmation_mismatch',409);
  if(stored.executedAt)return Response.json({ok:true,outcome:'applied',replayed:true});
  const {error:invalid,changes}=favouriteChanges(stored.args.changes);
  if(invalid)return invalid;
  const {error,states}=await memberships(env,changes.map(change=>change.channelId));
  if(error)return error;
  // Already as asked (a lost reply, or the site did it): the set-state holds. Otherwise a membership that moved since the confirmation refuses the whole list.
  const stale=changes.filter((change,index)=>states[index].favourite!==change.favourite&&states[index].addedAt!==stored.state[index]).map(change=>change.channelId);
  if(stale.length)return refuse('stale_state',409,{channelIds:stale});
  const answer=favouriteSplit(changes,states),pending=new Set(answer.changedChannelIds);
  if(!pending.size)return Response.json({ok:true,outcome:'noop',...answer});
  try{await ChannelFavourites.setChannelFavourites(env,changes.filter(change=>pending.has(change.channelId)));}
  catch{return refuse(UNAVAILABLE,503,{state:'unknown'});}
  return Response.json({ok:true,outcome:'applied',...answer});
 },
 async readback(confirmation,env,stored){
  const {error,states}=await memberships(env,(stored.args.changes||[]).map(change=>change.channelId));
  return error||Response.json({channels:states});
 },
});
