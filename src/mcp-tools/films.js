// AIR-1086 (ADR 0293): Film, Person and taste reads of /mcp/site. MCP holds no second read model: every tool calls the domain reader, or the route function, that the site itself uses,
// in-process. Read only (ADR 0107). Contract: docs/reference/api/mcp.md "Films, Persons and taste on /mcp/site". Handlers run at request time, so Worker globals are resolved there.
const MAX_RESULT_BYTES=256*1024;
// Source pages one filtered person_filmography call may read (each at most PERSON_PAGE_MAX_LIMIT Films).
const FILMOGRAPHY_SCAN_PAGES=6;
const toolError=message=>({result:mcpToolError(message)});
const bounded=answered=>{
 const text=answered.result?.content?.[0]?.text;
 return text&&new TextEncoder().encode(text).length>MAX_RESULT_BYTES?toolError('The result is over '+MAX_RESULT_BYTES+' bytes: ask for a smaller limit or fewer sections.'):answered;
};
const payload=(status,body)=>bounded(mcpPayload(status,body));
const fromRoute=async work=>bounded(await mcpDomain(work));
const internalUrl=(path,params)=>{const url=new URL('https://iptv.internal'+path);for(const [key,value] of Object.entries(params))url.searchParams.set(key,value);return url;};

const str=(maxLength,description)=>({type:'string',maxLength,description});
const int=(minimum,maximum,description)=>({type:'integer',minimum,maximum,description});
const bool=description=>({type:'boolean',description});
const oneOf=(values,description)=>({type:'string',enum:values,description});
const schema=(properties,required=[])=>({type:'object',properties,...(required.length?{required}:{}),additionalProperties:false});
// The closed types of the schema, checked here because the registry refuses unknown keys only.
function invalid(args,{properties,required=[]}){
 for(const name of required)if(args[name]===undefined)return '"'+name+'" is required.';
 for(const [name,value] of Object.entries(args)){
  const rule=properties[name];
  if(rule.type==='string'&&(typeof value!=='string'||value.length>(rule.maxLength??200)||rule.enum&&!rule.enum.includes(value)||required.includes(name)&&!value))return '"'+name+'" is not a valid value.';
  if(rule.type==='boolean'&&typeof value!=='boolean')return '"'+name+'" must be true or false.';
  if(rule.type==='integer'&&(!Number.isInteger(value)||value<rule.minimum||value>rule.maximum))return '"'+name+'" must be an integer from '+rule.minimum+' to '+rule.maximum+'.';
  if(rule.type==='number'&&(typeof value!=='number'||!(value>=rule.minimum&&value<=rule.maximum)))return '"'+name+'" must be a number from '+rule.minimum+' to '+rule.maximum+'.';
  if(rule.type==='array'&&(!Array.isArray(value)||value.length>rule.maxItems||value.some(item=>!rule.items.enum.includes(item))))return '"'+name+'" is not a valid list.';
 }
 return null;
}
const tool=(name,title,description,inputSchema,run)=>({definition:{name,title,description,inputSchema,annotations:MCP_READ},handler:async(args,context)=>{
 const problem=invalid(args,inputSchema);
 if(problem)return toolError(problem);
 try{return await run(args,context);}catch{return toolError(name+' is unavailable.');}
}});
// Query parameters of a route reader from the given arguments; `flag` spells a true boolean as the reader expects it and drops false where false means "no filter".
const queryOf=(args,names)=>Object.fromEntries(names.filter(([name])=>args[name]!==undefined).map(([name,param,flag])=>[param||name,flag?(args[name]?'1':null):String(args[name])]).filter(([,value])=>value!==null));

const FILM_ID=str(300,'Film id from another tool: "film:…", "tmdb_<n>" or a Letterboxd id.');
const PERSON_ID=str(300,'Person id from person_search: "person:…".');
const SECTIONS=['watchlist','availability','personal','predictions','rarity'];
const filmRead=(env,filmId,sections)=>fromRoute(()=>{
 const segment=encodeURIComponent(filmId);
 return filmPageSectionsRoute({method:'GET'},env,internalUrl('/api/catalog/film-id/'+segment,{sections:sections.join(',')}),segment);
});

// The prediction marks of one filmography page. At the `film_id` route it is the site's own reader. At the `legacy` route the Person page shows none, so the stored pointers of the
// Film's trusted ids are read here through the Film page's reader, in its key precedence: one claims read and one rows read per page. Freshness is not decided: the state is `stored`.
const CLAIMS_SQL="SELECT film_id,scheme,value FROM film_external_id WHERE film_id IN (SELECT value FROM json_each(?)) AND trusted=1 AND conflicting=0 AND scheme IN ('tmdb','letterboxd') ORDER BY film_id,scheme DESC,value";
const finite=value=>typeof value==='number'&&Number.isFinite(value)?value:null;
const mark=(state,prediction)=>({state,predictedRating:finite(prediction?.predictedRating),probability4Plus:finite(prediction?.probability4Plus),confidence:prediction?.confidence??null});
async function predictionMarks(env,films){
 if(await viewPredictionSelect(env))return personPagePredictions(env,films);
 const db=FilmPersonAuthority.database(env),ids=films.map(film=>film.filmId),keys=new Map();
 for(const claim of await FilmPersonAuthority.many(db,CLAIMS_SQL,[JSON.stringify(ids)])){
  const key=claim.scheme==='tmdb'?(/^[1-9]\d{0,11}$/.test(claim.value)?'tmdb_'+claim.value:null):claim.value;
  if(key)keys.set(claim.film_id,[...(keys.get(claim.film_id)||[]),key]);
 }
 const statements=[PredictionD1.filmPredictionHeadStatement(),PredictionD1.filmPredictionRowsStatement([...new Set([...keys.values()].flat())])];
 const [head,rows]=await FilmPersonAuthority.readBatch(db,statements.map(([sql,params])=>[sql,params,'many']));
 if(!PredictionD1.filmPredictionHead(head[0]).authoritative)return null;
 const stored=new Map(PredictionD1.filmPredictionItems(rows,canonicalMoodFacet).map(({storageId,item})=>[storageId,item?.prediction]));
 return new Map(ids.map(id=>{
  const own=keys.get(id);
  if(!own)return [id,mark('unavailable')];
  const found=own.map(key=>stored.get(key)).find(Boolean);
  return [id,found?mark('stored',found):mark('none')];
 }));
}

async function filmography(args,{env}){
 const personId=args.personId,limit=args.limit??25,minimum=args.minPredictedRating;
 const base=queryOf(args,[['role'],['status'],['watchlist','watchlist',true],['programme','programme',true],['order']]);
 const read=(size,cursor)=>PersonPageRoute.personPageFilmography(env,encodeURIComponent(personId),new URLSearchParams({...base,limit:String(size),...(cursor?{cursor}:{})}),{predictions:films=>predictionMarks(env,films)});
 if(minimum===undefined){const answered=await read(limit,args.cursor);return payload(answered.status,answered.body);}
 // The filter runs on the server over whole source pages. A page is never larger than the room left, so `next` never skips a match.
 const films=[],scan={films:0,withoutPrediction:0,predictionUnavailable:0};
 let cursor=args.cursor,answered,pages=0,programme='complete';
 do{
  answered=await read(limit-films.length,cursor);
  if(answered.status!==200)return payload(answered.status,answered.body);
  // One incomplete source page makes the whole answer incomplete: a later complete page proves nothing about it.
  if(answered.body.programme?.state!=='complete')programme='incomplete';
  for(const film of answered.body.films){
   scan.films++;
   const rating=film.prediction?.predictedRating;
   if(typeof rating==='number'){if(rating>=minimum)films.push(film);}
   else if(film.prediction?.state==='none')scan.withoutPrediction++;
   else scan.predictionUnavailable++;
  }
  cursor=answered.body.next;
 }while(cursor&&films.length<limit&&++pages<FILMOGRAPHY_SCAN_PAGES);
 const {next,...body}=answered.body;
 return payload(200,{...body,programme:{state:programme},films,minPredictedRating:minimum,scanned:scan,...(cursor?{next:cursor}:{})});
}

mcpPublish('/mcp/site',{instructions:'Films, Persons and taste: find an id with film_search or person_search first. Lists are paged: pass `next` (film_history: page.nextCursor) back as cursor. An unknown or unavailable fact is not zero, not watched and not unwatched.',tools:[
 tool('film_search','Search films','Search every known film by title or id (original, alternative, TMDB, Letterboxd), one result per film, or browse with filters. rare=true keeps «rare guests» (at most 5 known airing days in 60) with a current or upcoming show; refused while unavailable. Paged by cursor, limit 1-50.',schema({
  q:str(200,'Title or id; omit to browse.'),limit:int(1,50,'Page size, default 25.'),cursor:str(2000,'`next` of the previous page.'),sort:oneOf(['relevance','alphabetical','recent','availability'],'Order.'),direction:oneOf(['asc','desc'],'Order direction.'),
  watchlist:bool('Watchlist members or non-members.'),watched:bool('Watched or proven not watched.'),rated:bool('Rated or proven not rated.'),ratingMin:{type:'number',minimum:0.5,maximum:5,description:'Own rating from.'},
  yearMin:int(0,9999,'Year from.'),yearMax:int(0,9999,'Year to.'),runtimeMin:int(0,99999,'Minutes from.'),runtimeMax:int(0,99999,'Minutes to.'),genre:str(80,'Genre.'),countries:str(150,'Production countries, ISO 3166-1 codes separated by commas; a film with any of them matches.'),available:bool('Filter by availability in the programme.'),soon:bool('Filter by upcoming showings.'),rare:bool('Only rare guests now in the programme.'),
 }),async(args,{env})=>{
  const input=queryOf(args,[['q'],['limit'],['cursor'],['sort'],['direction'],['watchlist'],['watched'],['rated'],['ratingMin','rating_min'],['yearMin','year_min'],['yearMax','year_max'],['runtimeMin','runtime_min'],['runtimeMax','runtime_max'],['genre'],['countries','country'],['available'],['soon'],['rare','rare',true]]);
  // AIR-1272: the «Редкие гости» switch of /films, `rare` with a current or upcoming show. An identity hit applies no filter, so the two are not combined.
  if(input.rare){
   const typed=input.q?FilmSearchReader.translateFilmSearchInput(input.q):null;
   if(typed&&(typed.ids.length||typed.slug))return toolError('q that names a Film by id takes no rare filter.');
   input.showing='true';
  }
  const answered=await FilmSearchReader.filmSearchResponse(env,input,{started:filmSearchStartedIds,programme:(searchEnv,options)=>PersonFilmFacts.readProgrammeSet(searchEnv,options),availability:(searchEnv,options)=>AvailabilityReader.openAvailabilityWindow(searchEnv,options),rarity:AiringRarityRead.rarityFilter});
  // A refused filter is an error, never an empty list that reads as «no rare films».
  if(input.rare&&answered.body.unavailable)return payload(503,{error:'filter_unavailable',unavailable:answered.body.unavailable});
  return payload(answered.http,answered.body);
 }),
 tool('film_get','Film details','One film: identity, metadata, credits, and the requested sections (default watchlist, availability, personal). Same body as the film page read.',schema({
  filmId:FILM_ID,sections:{type:'array',maxItems:SECTIONS.length,items:{type:'string',enum:SECTIONS},description:'Sections to read.'},
 },['filmId']),(args,{env})=>filmRead(env,args.filmId,args.sections?.length?args.sections:SECTIONS.slice(0,3))),
 tool('film_history','Film history','Predictions, rating events and diary viewings of one film, one chronological list. Paged: limit 1-100 (default 50), cursor is page.nextCursor.',schema({
  filmId:FILM_ID,limit:int(1,100,'Page size.'),cursor:str(200,'page.nextCursor of the previous page.'),
 },['filmId']),(args,{env})=>fromRoute(()=>filmHistoryRoute(env,internalUrl('/api/enrichment/history',queryOf(args,[['filmId'],['limit'],['cursor']]))))),
 tool('film_prediction','Film prediction','The stored taste prediction of one film with its fingerprint and freshness. A missing prediction is unknown, never a low rating.',schema({filmId:FILM_ID},['filmId']),
  (args,{env})=>filmRead(env,args.filmId,['predictions'])),
 tool('person_search','Search persons','Actors and directors by name or id. Paged by cursor, limit 1-50.',schema({
  q:str(200,'Name or id; omit to list.'),role:oneOf(['actor','director','both'],'Role held.'),watched:bool('Only persons with a watched film.'),watchlist:bool('Only persons with a Watchlist film.'),programme:bool('Only persons with a film in the programme.'),
  sort:oneOf(['name','relevance','films','watched'],'Order.'),direction:oneOf(['asc','desc'],'Order direction.'),limit:int(1,50,'Page size.'),cursor:str(2000,'`next` of the previous page.'),
 }),async(args,{env})=>{
  const input=queryOf(args,[['q'],['role'],['watched','watched',true],['watchlist','watchlist',true],['programme','programme',true],['sort'],['direction','dir'],['limit'],['cursor']]);
  const answered=await PersonCatalogReader.personCatalogResponse(env,input);
  return payload(answered.http,answered.body);
 }),
 tool('person_get','Person details','One person: names, roles, portrait and film counters.',schema({personId:PERSON_ID},['personId']),async(args,{env})=>{
  const answered=await PersonPageRoute.personPageDetail(env,encodeURIComponent(args.personId));
  return payload(answered.status,answered.body);
 }),
 tool('person_filmography','Person filmography','Films of one person with watched, rating, Watchlist, programme and prediction marks, by year. status "unmarked" means no watched mark (check watched.coverage). prediction.state "stored" means freshness is unchecked and the number may be stale, minPredictedRating included: confirm with film_prediction before relying on it. minPredictedRating keeps films predicted at least that; `scanned` counts films left out because they have no readable prediction. A page can be short or empty while `next` is present: continue with it.',schema({
  personId:PERSON_ID,role:oneOf(['actor','director'],'Role.'),status:oneOf(['watched','unmarked'],'Watched mark.'),watchlist:bool('Only Watchlist films.'),programme:bool('Only films in the programme.'),
  minPredictedRating:{type:'number',minimum:0.5,maximum:5,description:'Predicted rating from.'},order:oneOf(['new','old'],'By year.'),limit:int(1,50,'Page size, default 25.'),cursor:str(2000,'`next` of the previous page.'),
 },['personId']),filmography),
 tool('taste_profile','Taste profile','The published taste profile. Same body as GET /api/enrichment/profile.',schema({}),
  async(args,{env,execution})=>bounded(env.BUCKET?await mcpDomain(()=>mcpEnrichment(env,execution,'GET','/api/enrichment/profile')):{result:mcpToolError('Storage unavailable')})),
]});
