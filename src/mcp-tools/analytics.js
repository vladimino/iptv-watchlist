// AIR-1127: catalog_stats of /mcp/site. Counts of the Film catalog, filtered and grouped by ONE dimension. Compute-first: each call reads the owning D1 facts and derives the
// answer; nothing is stored, nothing is written, no provider is called (ADR 0107). Contract and measured cost: docs/reference/api/mcp.md "Catalog statistics on /mcp/site".
// Universe: every `film` row that is not a redirect source, so a merged Film counts once, under its survivor. An absent fact is `unknown`, never zero or a group of its own.
const DIMENSIONS=['year','decade','genre','director','actor','my_rating'];
const PERSON_DIMENSIONS=['director','actor'];
const GROUPS_DEFAULT=25,GROUPS_MAX=200,PERSON_GROUPS_MAX=50;
// D1 binds one string of at most 2 000 000 bytes: the matched set of a director/actor grouping travels as one JSON string.
const BOUND_MAX_BYTES=1900000;
const FILMS_SQL='SELECT f.id AS id,m.year AS year,m.genres_json AS genres FROM film f LEFT JOIN film_metadata m ON m.film_id=f.id WHERE NOT EXISTS (SELECT 1 FROM film_redirect r WHERE r.from_id=f.id)';
const FACTS_SQL='SELECT film_id,kind,value FROM personal_fact';
// The trusted ids that key a stored prediction, in the Film page's order (tmdb, then Letterboxd): the first key with a prediction answers for its Film.
const CLAIMS_SQL="SELECT film_id,scheme,value FROM film_external_id WHERE trusted=1 AND conflicting=0 AND scheme IN ('tmdb','letterboxd') ORDER BY film_id,scheme DESC,value";
// The legacy rows carry the fingerprint features beside the prediction, so they are read in pages and only the number is kept.
const PREDICTION_PAGE=1000;
// DISTINCT (person, Film): one Film counts once for a Person however many sources or records credit it. json_each is the outer table, so only the credits of matched Films are read.
const PERSON_PAIRS="WITH pairs AS (SELECT DISTINCT c.person_id AS person_id,c.film_id AS film_id,json_extract(j.value,'$[1]') AS mine,json_extract(j.value,'$[2]') AS predicted FROM json_each(?) j CROSS JOIN film_person_credit_record c ON c.film_id=json_extract(j.value,'$[0]') AND c.role=?)";
const PERSON_GROUPS_SQL=PERSON_PAIRS+' SELECT person_id,COUNT(*) AS films,COUNT(mine) AS rated,AVG(mine) AS averageRating,COUNT(predicted) AS predicted,AVG(predicted) AS averagePrediction,COUNT(*) OVER () AS total FROM pairs GROUP BY person_id ORDER BY films DESC,person_id LIMIT ?';
const PERSON_KNOWN_SQL="SELECT COUNT(*) AS n FROM json_each(?) j WHERE EXISTS (SELECT 1 FROM film_person_credit_record c WHERE c.film_id=json_extract(j.value,'$[0]') AND c.role=?)";

const reply=payload=>({result:{content:[{type:'text',text:JSON.stringify(payload)}],structuredContent:payload}});
const refuse=(reason,extra={})=>({result:{content:[{type:'text',text:JSON.stringify({error:reason,...extra})}],structuredContent:{error:reason,...extra},isError:true}});

// The stored genre names of one Film as group keys (one genre has several stored spellings: the groups of film_search). Empty means unknown.
const SYNONYMS=[['история','исторический','history'],['музыка','музыкальный','music'],['телевизионный фильм','телефильм','tv movie']];
function genresOf(json){
 let list;
 try{list=JSON.parse(json||'[]');}catch{return [];}
 const keys=(Array.isArray(list)?list:[]).map(item=>FilmSearch.normalizeFilmSearchText(typeof item==='string'?item:item?.name??'')).filter(Boolean);
 return [...new Set(keys.map(name=>SYNONYMS.find(group=>group.includes(name))?.[0]??name))];
}

const average=(sum,count)=>count?Math.round(sum/count*100)/100:null;
const newGroup=()=>({films:0,rated:0,ratingSum:0,predicted:0,predictionSum:0});
function add(group,film){
 group.films++;
 if(film.rating!==null){group.rated++;group.ratingSum+=film.rating;}
 if(film.prediction!==null){group.predicted++;group.predictionSum+=film.prediction;}
}
const shown=(key,group,predictionsKnown)=>({key,films:group.films,rated:group.rated,averageRating:average(group.ratingSum,group.rated),predicted:predictionsKnown?group.predicted:null,averagePrediction:predictionsKnown?average(group.predictionSum,group.predicted):null});

// Map(filmId -> stored predicted rating), or null without prediction authority.
async function storedPredictions(env,run){
 const scope=await viewPredictionSelect(env),[headSql,headParams]=PredictionD1.filmPredictionHeadStatement();
 if(!PredictionD1.filmPredictionHead((await run(headSql,headParams))[0]).authoritative)return null;
 const claims=[];
 for(const claim of await run(CLAIMS_SQL)){
  const key=claim.scheme==='tmdb'?(/^[1-9]\d{0,11}$/.test(claim.value)?'tmdb_'+claim.value:null):claim.value;
  if(key)claims.push({filmId:claim.film_id,key});
 }
 const keys=[...new Set(claims.map(claim=>claim.key))],ratings=new Map();
 const keep=(key,item)=>{const value=item?.prediction?.predictedRating;if(typeof value==='number')ratings.set(key,value);};
 if(scope){
  // The `film_id` route: the pinned view reader. A key counts only for the Film it resolves to.
  const {byKey}=await scope.read(keys);
  await scope.still();
  const owned=new Set(claims.filter(claim=>byKey[claim.key]?.filmId===claim.filmId).map(claim=>claim.key));
  for(const key of owned)keep(key,byKey[key].entry);
 }else for(let at=0;at<keys.length;at+=PREDICTION_PAGE){
  const [sql,params]=PredictionD1.filmPredictionRowsStatement(keys.slice(at,at+PREDICTION_PAGE));
  for(const {storageId,item} of PredictionD1.filmPredictionItems(await run(sql,params),canonicalMoodFacet))keep(storageId,item);
 }
 const byFilm=new Map();
 for(const {filmId,key} of claims)if(!byFilm.has(filmId)&&ratings.has(key))byFilm.set(filmId,ratings.get(key));
 return byFilm;
}

async function catalogStats(args,{env}){
 const groupBy=args.groupBy??null;
 if(groupBy!==null&&!DIMENSIONS.includes(groupBy))return refuse('invalid_arguments',{message:'groupBy must be one of '+DIMENSIONS.join(', ')+'.'});
 for(const name of ['watched','rated','watchlist','available'])if(args[name]!==undefined&&typeof args[name]!=='boolean')return refuse('invalid_arguments',{message:name+' must be true or false.'});
 for(const name of ['yearMin','yearMax'])if(args[name]!==undefined&&!(Number.isInteger(args[name])&&args[name]>=0&&args[name]<=9999))return refuse('invalid_arguments',{message:name+' must be an integer from 0 to 9999.'});
 for(const name of ['ratingMin','ratingMax'])if(args[name]!==undefined&&!(typeof args[name]==='number'&&args[name]>=0.5&&args[name]<=5))return refuse('invalid_arguments',{message:name+' must be a number from 0.5 to 5.'});
 const persons=PERSON_DIMENSIONS.includes(groupBy),most=persons?PERSON_GROUPS_MAX:GROUPS_MAX,limit=args.limit??GROUPS_DEFAULT;
 if(!Number.isInteger(limit)||limit<1||limit>most)return refuse('invalid_arguments',{message:'limit must be an integer from 1 to '+most+' for this grouping.'});

 const gate=await FilmPersonAuthority.readAuthority(env);
 if(gate?.state!=='open')return refuse('film_catalog_unavailable');
 const authorities=await PersonFilmFacts.readFactAuthorities(env);
 if(!authorities.personal.ok)return refuse('personal_unavailable',{reason:authorities.personal.reason});
 if(args.watchlist!==undefined&&!authorities.watchlist.ok)return refuse('watchlist_unavailable');
 let programme=null;
 if(args.available!==undefined){
  programme=await PersonFilmFacts.readProgrammeSet(env,{nowMs:Date.now()});
  // Only a complete window proves that a Film is NOT available.
  if(programme.state==='unavailable'||(programme.state!=='complete'&&args.available===false))return refuse('availability_'+programme.state,{reason:programme.reason});
 }
 const db=FilmPersonAuthority.database(env);
 let rowsRead=0;
 const run=async(sql,params=[])=>{const answer=await db.prepare(sql).bind(...params).all();if(!answer||answer.success===false||!Array.isArray(answer.results))throw new Error('catalog_stats_read_failed');rowsRead+=Number(answer.meta?.rows_read)||0;return answer.results;};

 // Predictions through the site's own readers on the served route. Absent authority means "no prediction figures", never zero predictions.
 let predictions=null;
 try{predictions=await storedPredictions(env,run);}catch{predictions=null;}

 const catalog=await run(FILMS_SQL);
 const facts=new Map();
 for(const row of await run(FACTS_SQL)){
  const fact=facts.get(row.film_id)||{watched:null,rating:null};
  if(row.kind==='rating'&&row.value!==null){fact.rating=Number(row.value);fact.watched=true;}
  if(row.kind==='watched')fact.watched=fact.watched===true||Number(row.value)===1;
  facts.set(row.film_id,fact);
 }
 const members=args.watchlist===undefined?null:new Set((await run(PersonFilmFacts.WATCHLIST_FILM_IDS_SQL)).map(row=>row.film_id));
 const available=programme&&new Set([...programme.marks].filter(([,mark])=>mark==='archive').map(([id])=>id));
 if(!PersonFilmFacts.sameFactAuthorities(authorities,await PersonFilmFacts.readFactAuthorities(env)))return refuse('facts_moved',{message:'Stored facts changed during the read: call again.'});

 const excludedUnknownYear=args.yearMin!==undefined||args.yearMax!==undefined;
 let unknownYear=0;
 const matched=[],coverage={year:0,genres:0,rating:0,prediction:0,watched:0,notWatched:0,noWatchFact:0};
 for(const row of catalog){
  const fact=facts.get(row.id),film={id:row.id,year:Number.isInteger(row.year)?row.year:null,genres:genresOf(row.genres),rating:fact?.rating??null,prediction:predictions?.get(row.id)??null};
  if(args.watched!==undefined&&(fact?.watched===true)!==args.watched)continue;
  if(args.rated!==undefined&&(film.rating!==null)!==args.rated)continue;
  if(args.ratingMin!==undefined&&!(film.rating!==null&&film.rating>=args.ratingMin))continue;
  if(args.ratingMax!==undefined&&!(film.rating!==null&&film.rating<=args.ratingMax))continue;
  if(members&&members.has(film.id)!==args.watchlist)continue;
  if(available&&available.has(film.id)!==args.available)continue;
  if(excludedUnknownYear){
   if(film.year===null){unknownYear++;continue;}
   if(args.yearMin!==undefined&&film.year<args.yearMin||args.yearMax!==undefined&&film.year>args.yearMax)continue;
  }
  matched.push(film);
  if(film.year!==null)coverage.year++;
  if(film.genres.length)coverage.genres++;
  if(film.rating!==null)coverage.rating++;
  if(film.prediction!==null)coverage.prediction++;
  coverage[fact?.watched===true?'watched':fact?.watched===false?'notWatched':'noWatchFact']++;
 }
 const total=newGroup();
 for(const film of matched)add(total,film);
 const {key,...totals}=shown(null,total,!!predictions);
 const body={catalogFilms:catalog.length,matched:totals,
  coverage:{withYear:coverage.year,withGenres:coverage.genres,withMyRating:coverage.rating,withPrediction:predictions?coverage.prediction:null,watched:coverage.watched,markedNotWatched:coverage.notWatched,noWatchFact:coverage.noWatchFact},
  predictions:predictions?{state:'stored'}:{state:'unavailable'},
  ...(programme?{availability:{state:programme.state}}:{}),
  ...(excludedUnknownYear?{excludedUnknownYear:unknownYear}:{})};

 if(persons){
  const set=JSON.stringify(matched.map(film=>[film.id,film.rating,film.prediction]));
  if(new TextEncoder().encode(set).length>BOUND_MAX_BYTES)return refuse('too_many_films',{message:'Narrow the filters to group by '+groupBy+'.'});
  const rows=await run(PERSON_GROUPS_SQL,[set,groupBy,limit]);
  const known=Number((await run(PERSON_KNOWN_SQL,[set,groupBy]))[0]?.n)||0;
  const cards=await PersonSearchReader.hydratePersonCards(PersonSearchReader.personSearchContext(env,{}),rows.map(row=>row.person_id));
  const round=value=>value===null?null:Math.round(value*100)/100;
  body.groups=rows.map(row=>{const card=cards.get(row.person_id);return {key:row.person_id,name:card?.name.value??card?.original??null,films:row.films,rated:row.rated,averageRating:round(row.averageRating),predicted:predictions?row.predicted:null,averagePrediction:predictions?round(row.averagePrediction):null};});
  body.totalGroups=Number(rows[0]?.total)||0;
  body.unknownFilms=matched.length-known;
 }else if(groupBy){
  const groups=new Map();
  let unknown=0;
  for(const film of matched){
   const keys=groupBy==='genre'?film.genres:groupBy==='my_rating'?(film.rating===null?[]:[film.rating]):film.year===null?[]:[groupBy==='decade'?film.year-film.year%10:film.year];
   if(!keys.length)unknown++;
   for(const name of keys){if(!groups.has(name))groups.set(name,newGroup());add(groups.get(name),film);}
  }
  // Time and rating read newest or highest first; genres by size.
  const order=groupBy==='genre'?(a,b)=>b[1].films-a[1].films||a[0].localeCompare(b[0],'ru'):(a,b)=>b[0]-a[0];
  body.groups=[...groups].sort(order).slice(0,limit).map(([name,group])=>shown(name,group,!!predictions));
  body.totalGroups=groups.size;
  body.unknownFilms=unknown;
 }
 return reply({...(groupBy?{groupBy}:{}),...body,work:{rowsRead}});
}

const flag=description=>({type:'boolean',description});
const year=description=>({type:'integer',minimum:0,maximum:9999,description});
const rating=description=>({type:'number',minimum:0.5,maximum:5,description});
mcpPublish('/mcp/site',{tools:[{
 definition:{name:'catalog_stats',title:'Catalog statistics',
  description:'Counts over the whole film catalog, optionally filtered and grouped by one of year, decade, genre, director, actor, my_rating, with the average own rating and average stored prediction (freshness unchecked). A film counts in each of its genres and persons; `unknownFilms` have no value for the grouping and are in no group. watched=false and rated=false mean no stored mark (coverage.noWatchFact), not proof. `available` means in the archive now. Grouping by country is not supported: no country fact is stored. averageRating covers `rated` films only, averagePrediction `predicted` films only.',
  inputSchema:{type:'object',properties:{
   groupBy:{type:'string',enum:DIMENSIONS,description:'Dimension; omit for totals only.'},watched:flag('Watched mark or rating stored, or not.'),rated:flag('Own rating stored, or not.'),ratingMin:rating('Own rating from.'),ratingMax:rating('Own rating to.'),
   watchlist:flag('Watchlist members or non-members.'),available:flag('In the archive now, or not.'),yearMin:year('Year from.'),yearMax:year('Year to.'),limit:{type:'integer',minimum:1,maximum:GROUPS_MAX,description:'Groups returned, default 25; at most 50 for director and actor.'},
  },additionalProperties:false},
  annotations:MCP_READ},
 handler:async(args,context)=>{try{return await catalogStats(args,context);}catch{return refuse('catalog_stats_unavailable');}},
}]});
