// AIR-1124 (ADR 0285, ADR 0293): «Особо жду» on /mcp/site. The read is the list of GET /api/anticipated (`listAnticipated`, the one active predicate); the write is the `anticipated_bell`
// action of admin_preview / admin_execute over the writer and Event of POST /api/anticipated (`setAnticipationVisible`). No second reader or writer. Unavailable is never an empty list.
const PAGE_DEFAULT=20,PAGE_MAX=50;
const anticipatedAnswer=(body,isError=false)=>({result:{content:[{type:'text',text:JSON.stringify(body)}],structuredContent:body,...(isError?{isError:true}:{})}});

const titlesOf=async(env,ids)=>{try{return (await CanonicalReadModel.displayTitles(env,ids)).titles;}catch{return new Map();}};
async function anticipatedGet(args,{env}){
 const limit=args.limit??PAGE_DEFAULT,offset=args.offset??0;
 if(!Number.isInteger(limit)||limit<1||limit>PAGE_MAX||!Number.isInteger(offset)||offset<0)return anticipatedAnswer({error:'invalid_arguments'},true);
 try{
  const items=await FilmAnticipation.listAnticipated(env),page=items.slice(offset,offset+limit);
  const titles=page.length?await titlesOf(env,page.map(item=>item.filmId)):new Map();
  const films=[];
  for(const item of page){
   const facts=await AnticipationEvents.readAnticipationFilmFacts(env,item.filmId);
   films.push({...item,title:titles.get(item.filmId)?.value??null,originalTitle:facts.originalTitle,year:facts.year});
  }
  return anticipatedAnswer({contract:FilmAnticipation.ANTICIPATION_CONTRACT,total:items.length,films,nextOffset:offset+page.length<items.length?offset+page.length:null});
 }catch(error){logAnticipatedFault('mcp_read',error);return anticipatedAnswer({error:'anticipated_unavailable'},true);}
}

mcpPublish('/mcp/site',{instructions:'anticipated_get lists the active «Особо жду» subscriptions; the bell is set or cleared by the admin action anticipated_bell.',tools:[
 {definition:{name:'anticipated_get',title:'«Особо жду»',description:'The Films the owner subscribed to with the «Особо жду» bell, oldest first, active subscriptions only. An error means unknown, never none. At most '+PAGE_MAX+' Films a page: pass nextOffset back as offset.',
   inputSchema:{type:'object',properties:{limit:{type:'integer'},offset:{type:'integer'}},additionalProperties:false},annotations:MCP_READ},handler:anticipatedGet},
]});

// ---- the bell ----
const bellRefuse=(refusal,status=409,extra={})=>Response.json({error:refusal,refusal,...extra},{status});
const bellUnavailable=(stage,error)=>{logAnticipatedFault(stage,error);return bellRefuse('anticipated_unavailable',503);};
// -> {found, state} or a refusal Response. The identity read and the refusals are those of POST /api/anticipated.
async function bellSubject(env,id){
 try{
  const found=await FilmAggregateResolver.resolveFilmIdentity(env,id);
  if(found.verdict==='invalid')return bellRefuse('invalid_request',400);
  if(found.verdict==='unavailable')return bellUnavailable('resolve',{code:found.reason});
  if(found.verdict!=='found'&&found.verdict!=='redirected')return bellRefuse('film_not_in_catalog');
  // The list read refuses an unreadable table or Diary domain: a state that cannot be listed is not previewed.
  await FilmAnticipation.listAnticipated(env);
  return {found,state:await FilmAnticipation.readAnticipation(env,found.filmId)};
 }catch(error){return bellUnavailable('mcp_subject',error);}
}
const bellRead=async(args,env)=>{const subject=await bellSubject(env,args.bellFilmId);return subject instanceof Response?subject:Response.json(subject.state);};
const bellStateVersion=state=>state.anticipated?'on:'+state.subscribedAt:'off';
mcpAdminAction({
 name:'anticipated_bell',summary:'set or clear the «Особо жду» bell of one Film (bellFilmId is tmdb_<n>, film:<id> or a Letterboxd id); preview reads the current bell, the target bell "on" or "off" is given at confirm',
 properties:{bellFilmId:{type:'string',minLength:1,maxLength:300},bell:{type:'string',enum:['on','off']}},
 preview:{required:['bellFilmId'],read:bellRead},
 confirm:{required:['bellFilmId','bell']},
 capability:{id:'anticipated_bell',version:1,subjectKinds:['film'],healthActionCode:'anticipated_bell',budget:{maxRecords:1,maxWritesPerRecord:5},compensation:{kind:'manual'}},
 async observe(args,env){
  const subject=await bellSubject(env,args.bellFilmId);
  if(subject instanceof Response)return subject;
  const {found,state}=subject;
  return {pin:'bell.'+(await adminDigest(JSON.stringify([found.filmId,bellStateVersion(state),args.bell]))).slice(0,32),subject:{kind:'film',id:found.filmId},records:[{id:found.filmId,version:bellStateVersion(state)}],details:{...state,requested:args.bell},state};
 },
 applied:stored=>Boolean(stored.executedAt),
 async run(confirmation,env,stored){
  const subject=await bellSubject(env,stored.args.bellFilmId);
  if(subject instanceof Response)return subject;
  const {found,state}=subject,target=stored.args.bell==='on';
  // An executed confirmation is only replayed: writing again would undo a later change of the owner.
  if(stored.executedAt)return Response.json({...state,replayed:true});
  if(found.filmId!==confirmation.subject.id||state.anticipated!==target&&bellStateVersion(state)!==bellStateVersion(stored.state))return bellRefuse('state_changed');
  try{return Response.json(await AnticipationEvents.setAnticipationVisible(env,found.filmId,target,()=>anticipationEventFilm(env,found)));}catch(error){return bellUnavailable('write',error);}
 },
 readback:(confirmation,env,stored)=>bellRead(stored.args,env),
});
