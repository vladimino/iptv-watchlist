// AIR-1127: analytics_query of /mcp/site. One declarative, allowlisted query over a named dataset; no SQL comes from the caller. Compute-first: each call reads the owning D1 facts and
// derives the rows in memory; nothing is stored or written and no provider is called (ADR 0107). Contract and measured cost: docs/reference/api/mcp.md "Analytics on /mcp/site".
// Two parts: the engine (filters, grouping, metrics over plain rows) knows no domain; a dataset declares its fields and loads its rows. A new dataset is one more entry of DATASETS.

// ---- engine --------------------------------------------------------------------------------------------------------------------------------------------------------------------
const LIMIT_DEFAULT=50,LIMIT_MAX=200,FILTERS_MAX=10,GROUPS_BY_MAX=2,METRICS_MAX=10,HAVING_MAX=5,SORT_MAX=3,IN_MAX=50,CALIBRATION_MIN=30,RESULT_MAX_BYTES=256*1024,GROUP_KEYS_MAX=100000;
const COMPARE=['gt','gte','lt','lte'];
// Filter operators by field type.
const FILTER_OPS={number:['eq','ne','in',...COMPARE],string:['eq','ne','in'],date:['eq','ne',...COMPARE,'lastDays']};
const METRIC_OPS=['count','countKnown','countDistinct','avg','min','max','stddev','mae','bias','exactMatchRate','distribution','calibration'];
const ERROR_METRICS=['mae','bias','exactMatchRate'];
const DATE_VALUE=/^\d{4}-\d{2}-\d{2}$/;
// A calendar day: 2026-02-30 is not one.
const calendarDay=value=>typeof value==='string'&&DATE_VALUE.test(value)&&!Number.isNaN(Date.parse(value))&&new Date(value).toISOString().slice(0,10)===value;
class QueryInvalid extends Error{}
const must=(ok,message)=>{if(!ok)throw new QueryInvalid(message);};
const plain=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const listOf=(value,name,max,keys)=>{
 if(value===undefined)return [];
 must(Array.isArray(value)&&value.length<=max,name+' must be a list of at most '+max+'.');
 for(const item of value)must(keys===null||plain(item)&&Object.keys(item).every(key=>keys.includes(key)),name+' items take only '+(keys||[]).join(', ')+'.');
 return value;
};
const round=value=>value===null?null:Math.round(value*10000)/10000;
const known=(row,field)=>{const value=row[field];return Array.isArray(value)?value.length>0:value!==null&&value!==undefined;};

function parseQuery(args,fields){
 const field=(name,where)=>{must(typeof name==='string'&&Object.hasOwn(fields,name),where+': unknown field "'+name+'". Fields: '+Object.keys(fields).join(', ')+'.');return fields[name];};
 const filters=listOf(args.filters,'filters',FILTERS_MAX,['field','op','value']).map(item=>{
  const {type}=field(item.field,'filters');
  must(FILTER_OPS[type].includes(item.op),'filters: "'+item.field+'" takes '+FILTER_OPS[type].join(', ')+'.');
  const scalar=value=>item.op==='lastDays'?Number.isInteger(value)&&value>=1&&value<=36500:type==='number'?Number.isFinite(value):type==='date'?calendarDay(value):typeof value==='string'&&value.length>0&&value.length<=100;
  must(item.op==='in'?Array.isArray(item.value)&&item.value.length>0&&item.value.length<=IN_MAX&&item.value.every(scalar):scalar(item.value),'filters: bad value for "'+item.field+'" '+item.op+'.');
  return item;
 });
 // An empty range (from above to) is a caller mistake, not an empty answer.
 for(const low of filters)for(const high of filters)if(low.field===high.field&&(low.op==='gt'||low.op==='gte')&&(high.op==='lt'||high.op==='lte'))
  must(low.value<high.value||low.value===high.value&&low.op==='gte'&&high.op==='lte','filters: the range of "'+low.field+'" is empty (from is above to).');
 const groupBy=listOf(args.groupBy,'groupBy',GROUPS_BY_MAX,null);
 for(const name of groupBy)field(name,'groupBy');
 must(new Set(groupBy).size===groupBy.length,'groupBy must not repeat a field.');
 const metrics=listOf(args.metrics,'metrics',METRICS_MAX,['op','field']).map(item=>{
  must(METRIC_OPS.includes(item.op),'metrics: op must be one of '+METRIC_OPS.join(', ')+'.');
  if(['countKnown','countDistinct','avg','min','max','stddev','distribution'].includes(item.op)){
   const {type}=field(item.field,'metrics '+item.op);
   must(!['avg','min','max','stddev'].includes(item.op)||type==='number','metrics: '+item.op+' needs a numeric field.');
  }else{
   must(item.field===undefined,'metrics: '+item.op+' takes no field.');
   // The accuracy metrics compare a prediction with an actual rating: a dataset without one has no such number.
   must(item.op==='count'||Object.hasOwn(fields,'actualRating'),'metrics: '+item.op+' belongs to dataset prediction_outcomes.');
  }
  return {...item,name:item.field===undefined?item.op:item.op+'_'+item.field};
 });
 if(!metrics.length)metrics.push({op:'count',name:'count'});
 const scalarNames=metrics.filter(item=>item.op!=='distribution'&&item.op!=='calibration').map(item=>item.name);
 const having=listOf(args.having,'having',HAVING_MAX,['metric','op','value']).map(item=>{
  must(item.metric==='n'||scalarNames.includes(item.metric),'having: metric must be n or one of the requested scalar metrics.');
  must(['eq',...COMPARE].includes(item.op)&&Number.isFinite(item.value),'having: op eq, gt, gte, lt or lte with a number.');
  return item;
 });
 const sort=listOf(args.sort,'sort',SORT_MAX,['by','dir']).map(item=>{
  must(item.by==='n'||scalarNames.includes(item.by)||groupBy.includes(item.by),'sort: by must be n, a requested scalar metric or a groupBy field.');
  must(item.dir===undefined||item.dir==='asc'||item.dir==='desc','sort: dir is asc or desc.');
  return {by:item.by,dir:item.dir??'desc'};
 });
 const limit=args.limit??LIMIT_DEFAULT;
 must(Number.isInteger(limit)&&limit>=1&&limit<=LIMIT_MAX,'limit must be an integer from 1 to '+LIMIT_MAX+'.');
 return {filters,groupBy,metrics,having,sort,limit};
}

function compare(value,op,wanted){
 if(op==='eq')return value===wanted;
 if(op==='gt')return value>wanted;
 if(op==='gte'||op==='lastDays')return value>=wanted;
 if(op==='lt')return value<wanted;
 return value<=wanted;
}
// A row with an unknown value matches no filter on that field (`ne` included) and is counted.
function applyFilters(rows,filters,today){
 const unknown={};
 const prepared=filters.map(item=>item.op==='lastDays'?{...item,value:today(item.value)}:item);
 const kept=rows.filter(row=>prepared.every(({field,op,value})=>{
  if(!known(row,field)){unknown[field]=(unknown[field]||0)+1;return false;}
  const values=Array.isArray(row[field])?row[field]:[row[field]];
  if(op==='in')return values.some(item=>value.includes(item));
  if(op==='ne')return !values.includes(value);
  return values.some(item=>compare(item,op,value));
 }));
 return {kept,unknown};
}

const mean=values=>values.length?values.reduce((sum,value)=>sum+value,0)/values.length:null;
// Sample standard deviation: one value shows no spread, so it is unknown.
const deviation=values=>{if(values.length<2)return null;const center=mean(values);return Math.sqrt(values.reduce((sum,value)=>sum+(value-center)**2,0)/(values.length-1));};
const valuesOf=(rows,field)=>rows.flatMap(row=>Array.isArray(row[field])?row[field]:row[field]===null||row[field]===undefined?[]:[row[field]]);
// The math of the accuracy diagnostics (accuracyMetrics of src/enrichment.js): error = actual - predicted; calibration only from 30 outcomes, in five probability bins.
function metric(rows,{op,field}){
 if(op==='count')return rows.length;
 if(op==='countKnown')return rows.filter(row=>known(row,field)).length;
 if(op==='stddev')return round(deviation(valuesOf(rows,field)));
 if(op==='countDistinct')return new Set(valuesOf(rows,field)).size;
 if(op==='avg')return round(mean(valuesOf(rows,field)));
 if(op==='min'||op==='max'){const values=valuesOf(rows,field);return values.length?values.reduce((a,b)=>Math[op](a,b)):null;}
 if(op==='distribution'){const counts=Object.create(null);for(const value of valuesOf(rows,field))counts[value]=(counts[value]||0)+1;return {values:Object.fromEntries(Object.entries(counts).sort((a,b)=>b[1]-a[1]).slice(0,IN_MAX)),distinct:Object.keys(counts).length,unknown:rows.filter(row=>!known(row,field)).length};}
 if(ERROR_METRICS.includes(op)){
  const errors=rows.map(row=>row.actualRating-row.predictedRating);
  return round(mean(op==='mae'?errors.map(Math.abs):op==='bias'?errors:errors.map(error=>Number(error===0))));
 }
 const scored=rows.filter(row=>typeof row.probability4Plus==='number'),n=scored.length;
 if(n<CALIBRATION_MIN)return {n,minimumN:CALIBRATION_MIN,brier:null,bins:null};
 const actual=row=>Number(row.actualRating>=4);
 return {n,minimumN:CALIBRATION_MIN,brier:round(mean(scored.map(row=>(row.probability4Plus-actual(row))**2))),bins:[0,.2,.4,.6,.8].map((from,i)=>{const items=scored.filter(row=>row.probability4Plus>=from&&(i===4?row.probability4Plus<=1:row.probability4Plus<from+.2));return {from,to:round(from+.2),count:items.length,meanPrediction:round(mean(items.map(row=>row.probability4Plus))),observed4Plus:round(mean(items.map(actual)))};})};
}
const measured=(rows,metrics)=>({n:rows.length,metrics:Object.fromEntries(metrics.map(item=>[item.name,metric(rows,item)]))});

// A row counts in every value of a multi-valued dimension; a row with an unknown dimension is in no group and counted per dimension.
function grouped(rows,{groupBy,metrics,having,sort,limit}){
 const unknown={},groups=new Map();
 for(const row of rows){
  const missing=groupBy.filter(field=>!known(row,field));
  if(missing.length){for(const field of missing)unknown[field]=(unknown[field]||0)+1;continue;}
  let keys=[[]];
  for(const field of groupBy)keys=keys.flatMap(key=>[].concat(row[field]).map(value=>[...key,value]));
  for(const key of keys){const id=JSON.stringify(key);if(!groups.has(id)){if(groups.size>=GROUP_KEYS_MAX)return {tooLarge:true};groups.set(id,{key,rows:[]});}groups.get(id).rows.push(row);}
 }
 const read=(group,by)=>by==='n'?group.n:Object.hasOwn(group.metrics,by)?group.metrics[by]:group.key[by];
 const order=sort.length?sort:[{by:'n',dir:'desc'}];
 // A condition on n needs no metric: it drops groups before any metric is computed.
 const sized=[...groups.values()].filter(group=>having.every(item=>item.metric!=='n'||compare(group.rows.length,item.op,item.value)));
 const all=sized.map(group=>({key:Object.fromEntries(groupBy.map((field,i)=>[field,group.key[i]])),...measured(group.rows,metrics)}))
  .filter(group=>having.every(item=>{const value=read(group,item.metric);return value!==null&&compare(value,item.op,item.value);}))
  .sort((a,b)=>{
   for(const {by,dir} of order){
    const left=read(a,by),right=read(b,by);
    if(left===right)continue;
    if(left===null||right===null)return left===null?1:-1;
    return (left<right?-1:1)*(dir==='asc'?1:-1);
   }
   return JSON.stringify(a.key)<JSON.stringify(b.key)?-1:1;
  });
 return {groups:all.slice(0,limit),totalGroups:all.length,unknown};
}

// ---- dataset prediction_outcomes ------------------------------------------------------------------------------------------------------------------------------------------------
// One row per first dated viewing of a Film that has a rating and a prediction generated strictly before that day began in Madrid.
const STAGE_B_SQL="SELECT state,generation,flip_generation AS flip FROM personal_stage WHERE stage='B'";
const VIEWINGS_SQL=()=>'SELECT film_id,watched_date,viewings,rating_at_entry,rewatch,rewatch_rows FROM personal_viewing WHERE '+FilmRemoval.notRemoved('personal_viewing.film_id')+' ORDER BY film_id,watched_date,viewing_key';
// ADR 0311: a removed Film is left out of the datasets; its facts stay stored.
const RATINGS_SQL=()=>"SELECT film_id FROM personal_fact WHERE kind='rating' AND value IS NOT NULL AND "+FilmRemoval.notRemoved('personal_fact.film_id');
const liveFilms=sql=>'SELECT w.film_id AS film_id FROM ('+sql+') w WHERE '+FilmRemoval.notRemoved('w.film_id');
const CLAIMS_SQL="SELECT film_id,scheme,value FROM film_external_id WHERE film_id IN (SELECT value FROM json_each(?)) AND trusted=1 AND conflicting=0 AND scheme IN ('tmdb','letterboxd') ORDER BY film_id,scheme DESC,value";
const GENRES_SQL='SELECT film_id,genres_json FROM film_metadata WHERE film_id IN (SELECT value FROM json_each(?))';
const DIARY_SQL='SELECT newest_watched_date AS newest,oldest_watched_date AS oldest,reached_end AS reachedEnd FROM personal_diary_cursor WHERE id=1';
// One genre has several stored spellings: the normalisation of film_search.
const genreNames=json=>[...new Set(FilmSearchReader.genresOf(json).map(FilmSearchReader.genreKey))];
const EXECUTION_TRAITS=['plot_engine','pace','stakes','decision_logic','protagonist_competence','opposition_competence','problem_solving','plan_counterplan_strength','multi_party_goals','chemistry','payoff','ending_quality','technical_plausibility','action_readability','hero_vulnerability'];
const numberField={type:'number'},stringField={type:'string'};
const OUTCOME_FIELDS={
 filmId:stringField,watchedDate:{type:'date'},watchedMonth:stringField,watchedYear:numberField,actualRating:numberField,predictedRating:numberField,probability4Plus:numberField,error:numberField,absError:numberField,
 genre:stringField,profileVersion:numberField,confidence:stringField,sourceBasis:stringField,mood:stringField,plotMechanic:stringField,...Object.fromEntries(EXECUTION_TRAITS.map(name=>['execution.'+name,stringField])),
};
function traitsOf(features){
 // Only a stored value of the closed vocabulary; the legacy index (`prediction_fingerprint.features_json`) stores none.
 const traits={sourceBasis:SOURCE_BASIS.includes(features?.sourceBasis)?features.sourceBasis:null,mood:[...canonicalMoodFacet(features).moodIds],plotMechanic:Array.isArray(features?.plotMechanics)?features.plotMechanics:[]};
 for(const name of EXECUTION_TRAITS){const value=features?.execution?.[name];traits['execution.'+name]=typeof value==='string'&&value!=='unknown'?value:null;}
 return traits;
}
const NO_TRAITS=()=>({sourceBasis:null,mood:[],plotMechanic:[],...Object.fromEntries(EXECUTION_TRAITS.map(name=>['execution.'+name,null]))});
const storageKey=claim=>claim.scheme==='tmdb'?(/^[1-9]\d{0,11}$/.test(claim.value)?'tmdb_'+claim.value:null):claim.value;
const grouping=(rows,key)=>{const out=new Map();for(const row of rows){if(!out.has(row[key]))out.set(row[key],[]);out.get(row[key]).push(row);}return out;};
const stageOpen=row=>!!row&&row.state==='open'&&row.flip!=null&&Number(row.generation)===Number(row.flip);

// The `film_id` prediction route (ADR 0245): every stored version by canonical `film.id` (current and lineage) and the fingerprint content each version is bound to. A merge moves ownership by
// `film_redirect` without rewriting rows, so the versions of the retired ids are the survivor's too. A version without a known generation time (imported, unknown provenance) is never "before".
const FILM_VERSIONS_SQL='SELECT v.film_id AS filmId,v.predicted_rating AS predictedRating,v.probability_4plus AS probability4Plus,v.confidence,v.profile_version AS profileVersion,v.generated_at AS generatedAt,'
 +'v.bound_fingerprint_hash AS fingerprintHash FROM json_each(?) j CROSS JOIN film_prediction_version v ON v.film_id=j.value';
const FILM_FEATURES_SQL="SELECT f.film_id AS filmId,f.fingerprint_hash AS fingerprintHash,f.features_json AS features FROM json_each(?) j CROSS JOIN film_prediction_fingerprint f ON f.film_id=json_extract(j.value,'$[0]') AND f.fingerprint_hash=json_extract(j.value,'$[1]')";
const contentKey=item=>item.filmId+' '+item.fingerprintHash;

// -> {versions: Map(film id -> versions), featuresOf(picked versions) -> Map(version -> features text), still()} or {refused}.
async function relationalHistory(run,scope,filmIds){
 const survivor=new Map((await run(REDIRECTS_TO_SQL,[JSON.stringify(filmIds)])).map(row=>[row.from_id,row.to_film_id]));
 const rows=await run(FILM_VERSIONS_SQL,[JSON.stringify([...filmIds,...survivor.keys()])]);
 return {versions:grouping(rows.map(row=>({...row,film:survivor.get(row.filmId)??row.filmId})),'film'),
  // The content of exactly the version's own binding, whatever the pointer now designates.
  featuresOf:async picked=>{
   const pairs=new Map(picked.map(({version})=>[contentKey(version),[version.filmId,version.fingerprintHash]]));
   const stored=new Map((await run(FILM_FEATURES_SQL,[JSON.stringify([...pairs.values()])])).map(row=>[contentKey(row),row.features]));
   return new Map(picked.map(({version})=>[version,stored.get(contentKey(version))]));
  },
  still:()=>scope.still().then(()=>true,()=>false)};
}

// The legacy route: versions under the Film's trusted storage ids; traits only when the current fingerprint has the hash the version was made from.
async function legacyHistory(run,filmIds){
 const [headSql,headParams]=PredictionD1.filmPredictionHeadStatement();
 if(!PredictionD1.filmPredictionHead((await run(headSql,headParams))[0]).authoritative)return {refused:'prediction_history_unavailable'};
 const keys=new Map();
 for(const claim of await run(CLAIMS_SQL,[JSON.stringify(filmIds)])){const key=storageKey(claim);if(key)keys.set(claim.film_id,[...(keys.get(claim.film_id)||[]),key]);}
 const storageIds=[...new Set([...keys.values()].flat())];
 const stored=grouping(await run(...PredictionD1.predictionVersionsStatement(storageIds)),'storageId');
 const fingerprints=new Map((await run(...PredictionD1.predictionFingerprintsStatement(storageIds))).map(row=>[row.storageId,row]));
 return {versions:new Map(filmIds.map(id=>[id,(keys.get(id)||[]).flatMap(key=>stored.get(key)||[])])),
  featuresOf:async picked=>new Map(picked.map(({filmId,version})=>[version,(keys.get(filmId)||[]).map(key=>fingerprints.get(key)).find(item=>item&&version.fingerprintHash&&item.fingerprintHash===version.fingerprintHash)?.features])),
  still:async()=>true};
}

async function loadPredictionOutcomes(env,run){
 const gate=await FilmPersonAuthority.readAuthority(env);
 if(gate?.state!=='open')return {refused:'film_catalog_unavailable'};
 const authorities=await PersonFilmFacts.readFactAuthorities(env);
 const diaryStage=(await run(STAGE_B_SQL))[0];
 if(!authorities.personal.ok||!stageOpen(diaryStage))return {refused:'personal_unavailable'};

 const viewings=grouping(await run(VIEWINGS_SQL()),'film_id');
 const rated=(await run(RATINGS_SQL())).map(row=>row.film_id);
 const ids=JSON.stringify([...viewings.keys()]);
 // One route observation: the history of one authority only, closed by `still`.
 const scope=await viewPredictionSelect(env);
 const history=scope?await relationalHistory(run,scope,[...viewings.keys()]):await legacyHistory(run,[...viewings.keys()]);
 if(history.refused)return history;
 const {versions}=history;
 const genres=new Map((await run(GENRES_SQL,[ids])).map(row=>[row.film_id,genreNames(row.genres_json)]));
 // Earliest kept version of a viewed Film, out of the rows already read.
 const since=[...versions.values()].flat().reduce((min,item)=>Number.isFinite(Date.parse(item.generatedAt))&&(min===null||item.generatedAt<min)?item.generatedAt:min,null);
 const diary=(await run(DIARY_SQL))[0]??null;

 const excluded={rewatchViewings:0,undatedViewings:0,undatedRatings:0,noRatingAtEntry:0,noPrediction:0,noPredictionBeforeWatch:0};
 const picked=[],rows=[],coverage={firstViewings:0,rewatchUnknown:0,withTraits:0};
 const datedFilms=new Set();
 for(const [filmId,list] of viewings){
  const dated=list.filter(item=>item.watched_date);
  excluded.undatedViewings+=list.reduce((sum,item)=>sum+(item.watched_date?0:item.viewings),0);
  if(!dated.length)continue;
  datedFilms.add(filmId);
  // The first known day is all of its rows: the order of two entries of one day is not known.
  const date=dated[0].watched_date,day=dated.filter(item=>item.watched_date===date);
  const count=list=>list.reduce((sum,item)=>sum+item.viewings,0);
  excluded.rewatchViewings+=count(dated)-count(day);
  // A day that the Diary marks as rewatches only is not a first viewing.
  if(day.every(item=>item.rewatch==='true'&&!(item.rewatch_rows!=null&&item.rewatch_rows<item.viewings))){excluded.rewatchViewings+=count(day);continue;}
  excluded.rewatchViewings+=count(day)-1;
  coverage.firstViewings++;
  // Only the rating of the Diary entry (owner decision): the current rating may be that of a rewatch. Entries of one day that do not agree give none.
  const entered=new Set(day.map(item=>item.rating_at_entry));
  const actual=entered.size===1?day[0].rating_at_entry:null;
  if(actual===null){excluded.noRatingAtEntry++;continue;}
  const all=(versions.get(filmId)||[]).filter(item=>typeof item.predictedRating==='number'&&Number.isFinite(Date.parse(item.generatedAt)));
  if(!all.length){excluded.noPrediction++;continue;}
  const dayStart=OrchestrationPolicy.madridInstant(date,0,0);
  let version=null;
  for(const item of all){const at=Date.parse(item.generatedAt);if(at<dayStart&&(!version||at>Date.parse(version.generatedAt)))version=item;}
  if(!version){excluded.noPredictionBeforeWatch++;continue;}
  picked.push({filmId,date,day,actual,version});
 }
 const stored=await history.featuresOf(picked);
 if(!await history.still()||!PersonFilmFacts.sameFactAuthorities(authorities,await PersonFilmFacts.readFactAuthorities(env)))return {refused:'facts_moved'};
 for(const {filmId,date,day,actual,version} of picked){
  let features=null;
  try{features=stored.get(version)?JSON.parse(stored.get(version)):null;}catch{features=null;}
  if(features)coverage.withTraits++;
  if(day.some(item=>item.rewatch==='unknown'))coverage.rewatchUnknown++;
  const error=Number(actual)-version.predictedRating;
  rows.push({filmId,watchedDate:date,watchedMonth:date.slice(0,7),watchedYear:Number(date.slice(0,4)),actualRating:Number(actual),
   predictedRating:version.predictedRating,probability4Plus:typeof version.probability4Plus==='number'?version.probability4Plus:null,error,absError:Math.abs(error),
   genre:genres.get(filmId)||[],profileVersion:version.profileVersion??null,confidence:version.confidence??null,...(features?traitsOf(features):NO_TRAITS())});
 }
 for(const filmId of rated)if(!datedFilms.has(filmId))excluded.undatedRatings++;
 return {rows,meta:{coverage:{outcomes:rows.length,...coverage,diary:diary&&{newestWatchedDate:diary.newest,oldestWatchedDate:diary.oldest,reachedEnd:Number(diary.reachedEnd)===1}},dataSince:{predictions:since,outcomes:rows.reduce((min,row)=>min===null||row.watchedDate<min?row.watchedDate:min,null)},exclusions:excluded}};
}

// ---- datasets films and viewings ------------------------------------------------------------------------------------------------------------------------------------------------
// The taste facts of the watched Films (AIR-1129). Each fact is read from its owning domain by film.id: Personal (watched, rating, viewings), film_metadata (year, runtime, genres) and,
// only when the query names a director or an actor, the canonical Person credits. A country is not stored by any domain, so there is no country field.
const WATCHED_SQL=()=>"SELECT w.film_id AS film_id,(SELECT r.value FROM personal_fact r WHERE r.film_id=w.film_id AND r.kind='rating') AS rating FROM ("+PersonFilmFacts.WATCHED_FILM_IDS_SQL+') w WHERE '+FilmRemoval.notRemoved('w.film_id')+' ORDER BY w.film_id';
const METADATA_SQL='SELECT film_id,year,runtime,genres_json FROM film_metadata WHERE film_id IN (SELECT value FROM json_each(?))';
// One row per Film: the effective credit is the distinct (Film, Person, role) over every stored credit record (migration 0058).
const CREDITS_SQL="SELECT c.film_id AS film_id,c.role AS role,json_group_array(DISTINCT c.person_id) AS people FROM json_each(?) f CROSS JOIN film_person_credit_record c ON c.film_id=f.value AND c.role IN (SELECT value FROM json_each(?)) GROUP BY c.film_id,c.role";
const PERSON_ROLES=['director','actor'];
const RUNTIME_BUCKETS=[[90,'<90'],[110,'90-109'],[130,'110-129'],[150,'130-149'],[Infinity,'150+']];
const positive=value=>Number.isInteger(value)&&value>0?value:null;
function filmFacts(meta,people){
 const year=positive(meta?.year),runtime=positive(meta?.runtime),genre=meta?genreNames(meta.genres_json).sort():[];
 return {releaseYear:year,decade:year===null?null:year-year%10,runtime,runtimeBucket:runtime===null?null:RUNTIME_BUCKETS.find(([below])=>runtime<below)[1],
  genre,genreCombination:genre.length?genre.join(' + '):null,director:people?.director??[],actor:people?.actor??[]};
}
const FILM_FACT_FIELDS={releaseYear:numberField,decade:numberField,runtime:numberField,runtimeBucket:stringField,genre:stringField,genreCombination:stringField,director:stringField,actor:stringField};
const FILMS_FIELDS={filmId:stringField,rating:numberField,...FILM_FACT_FIELDS};
const VIEWINGS_FIELDS={filmId:stringField,watchedDate:{type:'date'},watchedMonth:stringField,watchedYear:numberField,ratingAtEntry:numberField,rewatch:stringField,...FILM_FACT_FIELDS};
const usedFields=query=>new Set([...query.groupBy,...query.filters.map(item=>item.field),...query.metrics.map(item=>item.field)]);

// The Person gate opens before the first content read and closes (`unmoved`) after the last one, the names of the answered groups included.
async function personFence(env){
 try{
  const gate=await CanonicalPersonReader.openPersonGate(env);
  return gate.authority.mode==='canonical'?{gate}:{refused:'person_authority_legacy'};
 }catch{return {refused:'person_unavailable'};}
}
// The display name of the Persons the answer names, by the one name hierarchy. A Person without a stored name stays null.
async function nameGroups(env,run,groups,fields){
 const ids=[...new Set(groups.flatMap(group=>fields.map(field=>group.key[field])))];
 if(!ids.length)return;
 // The alias is k: the name facts SQL has its own `j`.
 const sql='SELECT k.value AS person_id,'+FilmPersonAuthority.PERSON_NAME_FACTS_SQL('k.value')+' AS name_facts,'+FilmPersonAuthority.PERSON_ORIGINAL_SQL('k.value')+' AS original FROM json_each(?) k';
 // ADR 0334: stored names while the table exists.
 const table=await FilmPersonAuthority.personNameTablePresent(FilmPersonAuthority.database(env));
 const rows=table?await FilmPersonAuthority.readPersonNameRows(run,ids):await run(sql,[JSON.stringify(ids)]);
 const names=new Map(rows.map(row=>[row.person_id,CanonicalPersonReadModel.canonicalCreditName(row,LocalizationSources.declaredLanguage).name??null]));
 for(const group of groups)group.names=Object.fromEntries(fields.map(field=>[field,names.get(group.key[field])??null]));
}

// The shared part of both datasets: authorities, metadata, credits and the closing fences. `own` reads the Personal rows of the dataset.
async function loadTaste(env,run,query,own){
 const used=usedFields(query),roles=PERSON_ROLES.filter(role=>used.has(role));
 let person=null;
 if(roles.length){
  const fence=await personFence(env);
  if(fence.refused)return fence;
  person=fence.gate;
 }
 const film=await FilmPersonAuthority.readAuthority(env);
 if(film?.state!=='open')return {refused:'film_catalog_unavailable'};
 const authorities=await PersonFilmFacts.readFactAuthorities(env);
 if(!authorities.personal.ok)return {refused:'personal_unavailable'};
 const personal=await own(run,authorities);
 if(personal.refused)return personal;
 const ids=[...new Set(personal.rows.map(row=>row.film_id))],json=JSON.stringify(ids);
 const metadata=new Map((await run(METADATA_SQL,[json])).map(row=>[row.film_id,row]));
 const credits=new Map();
 if(roles.length)for(const row of await run(CREDITS_SQL,[json,JSON.stringify(roles)]))credits.set(row.film_id,{...credits.get(row.film_id),[row.role]:JSON.parse(row.people)});
 const facts=new Map(ids.map(id=>[id,filmFacts(metadata.get(id),credits.get(id))]));
 const coverage={films:ids.length,withoutMetadata:ids.filter(id=>!metadata.has(id)).length,...Object.fromEntries(roles.map(role=>['without_'+role,ids.filter(id=>!facts.get(id)[role].length).length]))};
 return {rows:personal.rows.map(row=>({...facts.get(row.film_id),...row.fields})),meta:{coverage:{...coverage,...personal.coverage},notStored:['country']},
  finish:async result=>{
   const named=query.groupBy.filter(field=>PERSON_ROLES.includes(field));
   if(result&&named.length)await nameGroups(env,run,result.groups,named);
   if(!PersonFilmFacts.sameFactAuthorities(authorities,await PersonFilmFacts.readFactAuthorities(env)))return 'facts_moved';
   if(person&&!await person.unmoved().catch(()=>false))return 'person_authority_moved';
   return null;
  }};
}

const loadFilms=(env,run,query)=>loadTaste(env,run,query,async()=>{
 const rows=(await run(WATCHED_SQL())).map(row=>({film_id:row.film_id,fields:{filmId:row.film_id,rating:row.rating===null?null:Number(row.rating)}}));
 return {rows,coverage:{rated:rows.filter(row=>row.fields.rating!==null).length}};
});

// One row per viewing: an entry that stands for several viewings of one day counts that many times. An undated viewing has an unknown date.
const loadViewings=(env,run,query)=>loadTaste(env,run,query,async()=>{
 if(!stageOpen((await run(STAGE_B_SQL))[0]))return {refused:'personal_unavailable'};
 const rows=[];
 for(const item of await run(VIEWINGS_SQL())){
  const date=item.watched_date??null;
  const row={film_id:item.film_id,fields:{filmId:item.film_id,watchedDate:date,watchedMonth:date&&date.slice(0,7),watchedYear:date&&Number(date.slice(0,4)),
   ratingAtEntry:item.rating_at_entry===null?null:Number(item.rating_at_entry),rewatch:item.rewatch==='unknown'?null:item.rewatch}};
  for(let n=0;n<item.viewings;n++)rows.push(row);
 }
 const diary=(await run(DIARY_SQL))[0]??null;
 return {rows,coverage:{viewings:rows.length,diary:diary&&{newestWatchedDate:diary.newest,oldestWatchedDate:diary.oldest,reachedEnd:Number(diary.reachedEnd)===1}}};
});

// ---- datasets watchlist and watchlist_adds -------------------------------------------------------------------------------------------------------------------------------------
// The Watchlist Films (AIR-1130) with the taste facts above, plus: membership (watchlist_film), add and removal dates (the `watchlist` Events: watchlist_change keeps only 8 snapshots),
// watched facts and viewings (Personal), the current prediction, «Особо жду» and the airing history of ADR 0298. A source that a query does not name is not read. A source that cannot
// answer leaves its fields unknown and says so under `coverage`; only the membership and the Personal authorities refuse the whole call.
const EVENTS_SQL="SELECT r.film_id AS film_id,r.source_ref AS ref,r.role AS role,e.occurred_at AS at FROM event_record e CROSS JOIN event_ref r ON r.event_id=e.id AND r.gen=e.gen "
 +"WHERE e.type='watchlist' AND r.role IN ('added','removed') AND COALESCE(json_extract(e.details,'$.baseline'),0)<>1 ORDER BY e.occurred_at,e.seq,r.role DESC,r.ord";
const EXTERNAL_IDS_SQL=()=>"SELECT scheme,value,film_id FROM film_external_id WHERE "+FilmRemoval.notRemoved('film_external_id.film_id')+" AND trusted=1 AND conflicting=0 AND ((scheme='letterboxd' AND value IN (SELECT value FROM json_each(?))) OR (scheme='tmdb' AND value IN (SELECT value FROM json_each(?))))";
const REDIRECTS_FROM_SQL='SELECT from_id,to_film_id FROM film_redirect WHERE from_id IN (SELECT value FROM json_each(?))';
const REDIRECTS_TO_SQL='SELECT from_id,to_film_id FROM film_redirect WHERE to_film_id IN (SELECT value FROM json_each(?))';
const EPG_RUN_SQL="SELECT programme_run_id AS run FROM published_epg_authority WHERE id=1 AND mode='d1' AND cutover='open'";
const LIVE_AIRED_SQL='SELECT s.canonical_film_id AS film_id,MAX(s.start_ms) AS last FROM json_each(?) j CROSS JOIN published_epg_show s ON s.canonical_film_id=j.value AND s.canonical_film_id IS NOT NULL AND s.programme_run_id=? AND s.start_ms<=? GROUP BY s.canonical_film_id';
// A slot that the current run lists under another film is that run's, not the history's (ADR 0298).
const HISTORY_AIRED_SQL='SELECT h.canonical_film_id AS film_id,MAX(h.start_ms) AS last FROM json_each(?) j CROSS JOIN airing_history h ON h.canonical_film_id=j.value '
 +'WHERE NOT EXISTS (SELECT 1 FROM published_epg_show s INDEXED BY published_epg_show_by_generation WHERE s.programme_run_id=? AND s.start_ms=h.start_ms AND s.channel_id=h.channel_id AND s.film_id IS NOT h.film_id AND s.start_ms<=?) GROUP BY h.canonical_film_id';
const HISTORY_SPAN_SQL='SELECT (SELECT MIN(start_ms) FROM airing_history) AS since,(SELECT COUNT(*) FROM airing_history WHERE canonical_film_id IS NULL) AS unattached';

const flag=value=>value?'yes':'no';
const madridDay=ms=>OrchestrationPolicy.madridDayKey(ms);
const daysBetween=(from,to)=>Math.round((Date.parse(to)-Date.parse(from))/86400000);
const addFields=date=>({addedDate:date,addedMonth:date&&date.slice(0,7),addedYear:date&&Number(date.slice(0,4))});
const DATE_FIELD={type:'date'};
const ADD_FIELDS={addedDate:DATE_FIELD,addedMonth:stringField,addedYear:numberField};
const PREDICTION_FIELDS={predictedRating:numberField,probability4Plus:numberField,profileVersion:numberField,confidence:stringField};
const AIRING_FIELDS={aired:stringField,lastAiredDate:DATE_FIELD,daysSinceAired:numberField};
const WATCHLIST_FIELDS={rarity:stringField,filmId:stringField,rating:numberField,viewing:stringField,anticipated:stringField,...ADD_FIELDS,daysOnList:numberField,...PREDICTION_FIELDS,...AIRING_FIELDS,...FILM_FACT_FIELDS};
const ADDS_FIELDS={filmId:stringField,stillListed:stringField,removedDate:DATE_FIELD,viewing:stringField,watchedAfterAdd:stringField,watchedDate:DATE_FIELD,daysToWatch:numberField,...ADD_FIELDS,...FILM_FACT_FIELDS};
const usesAny=(used,fields)=>Object.keys(fields).some(name=>used.has(name));

// Film id -> its episodes {added, removed} in Event order. A second `added` without a removal is the same episode; a `removed` without a known add has none. A reference that
// names no single trusted Film is counted and skipped, never guessed. -> null when the Events authority does not answer.
async function addEpisodes(env,run){
 try{await EventAuthority.requireD1Route(env);}catch{return null;}
 const events=await run(EVENTS_SQL);
 const source=item=>{const tmdb=/^tmdb_(\d+)$/.exec(item.ref);return tmdb?['tmdb',tmdb[1]]:['letterboxd',item.ref];};
 const loose=events.filter(item=>!item.film_id).map(source);
 const wanted=scheme=>JSON.stringify([...new Set(loose.filter(([name])=>name===scheme).map(([,value])=>value))]);
 const claimed=new Map();
 if(loose.length)for(const row of await run(EXTERNAL_IDS_SQL(),[wanted('letterboxd'),wanted('tmdb')])){const key=row.scheme+':'+row.value;claimed.set(key,claimed.has(key)&&claimed.get(key)!==row.film_id?null:row.film_id);}
 const named=events.map(item=>({...item,film:item.film_id??claimed.get(source(item).join(':'))??null}));
 const moved=new Map((await run(REDIRECTS_FROM_SQL,[JSON.stringify([...new Set(named.map(item=>item.film).filter(Boolean))])])).map(row=>[row.from_id,row.to_film_id]));
 const films=new Map();
 let unresolved=0;
 for(const item of named){
  if(!item.film){unresolved++;continue;}
  const id=moved.get(item.film)??item.film,list=films.get(id)||[],last=list.at(-1),open=last&&last.removed===null;
  if(item.role==='added'&&!open)list.push({added:madridDay(Date.parse(item.at)),removed:null});
  else if(item.role==='removed'&&open)last.removed=madridDay(Date.parse(item.at));
  films.set(id,list);
 }
 return {films,unresolved,since:events.length?madridDay(Date.parse(events[0].at)):null};
}

// The current prediction of each Film from the authority of the served route. At `film_id` it is the version the Film's own pointer names (a `conflict` pointer names none: unknown).
const FILM_CURRENT_SQL="SELECT p.film_id AS filmId,v.predicted_rating AS predictedRating,v.probability_4plus AS probability4Plus,v.confidence,v.profile_version AS profileVersion FROM json_each(?) j CROSS JOIN film_prediction_pointer p ON p.film_id=j.value AND p.state='present' CROSS JOIN film_prediction_version v ON v.film_id=p.film_id AND v.version_id=p.version_id";
async function currentPredictions(env,run,ids){
 const scope=await viewPredictionSelect(env);
 if(scope){
  const stored=new Map((await run(FILM_CURRENT_SQL,[JSON.stringify(ids)])).map(row=>[row.filmId,row]));
  // A route that moved during the read refuses the call.
  await scope.still();
  return new Map(ids.map(id=>[id,stored.get(id)??null]));
 }
 const [headSql,headParams]=PredictionD1.filmPredictionHeadStatement();
 if(!PredictionD1.filmPredictionHead((await run(headSql,headParams))[0]).authoritative)return null;
 const keys=new Map();
 for(const claim of await run(CLAIMS_SQL,[JSON.stringify(ids)])){const key=storageKey(claim);if(key)keys.set(claim.film_id,[...(keys.get(claim.film_id)||[]),key]);}
 const stored=new Map((await run(...PredictionD1.predictionCurrentStatement([...new Set([...keys.values()].flat())]))).map(row=>[row.storageId,row]));
 return new Map(ids.map(id=>[id,(keys.get(id)||[]).map(key=>stored.get(key)).find(row=>typeof row?.predictedRating==='number')??null]));
}

// Last airing per Film out of the retained history and the current run's started slots. Without the history table (migration 0106) everything is unknown, never "not shown".
async function airings(run,ids){
 if(!(await run(PublishedEpg.AIRING_HISTORY_PROBE_SQL)).length)return {last:null,coverage:{state:'unavailable',reason:'airing_history_not_applied'}};
 const retired=await run(REDIRECTS_TO_SQL,[JSON.stringify(ids)]),survivor=new Map(retired.map(row=>[row.from_id,row.to_film_id]));
 const wanted=JSON.stringify([...ids,...survivor.keys()]);
 const current=(await run(EPG_RUN_SQL))[0]?.run??null;
 let cutoff=null,rows=[];
 if(current!==null){
  cutoff=(await run('SELECT '+PublishedEpg.AIRING_HISTORY_CUTOFF+' AS ms',[current]))[0]?.ms??null;
  rows=await run(LIVE_AIRED_SQL,[wanted,current,cutoff]);
 }
 rows=rows.concat(await run(HISTORY_AIRED_SQL,[wanted,current,cutoff]));
 const span=(await run(HISTORY_SPAN_SQL))[0];
 const last=new Map();
 for(const row of rows){const id=survivor.get(row.film_id)??row.film_id;last.set(id,Math.max(row.last,last.get(id)??row.last));}
 // Without a current run the programme on air is not read, so absence cannot be proven.
 return {last,complete:span.since!==null&&cutoff!==null,coverage:{state:span.since===null?'empty':'ok',historySince:span.since===null?null:madridDay(span.since),unattachedSlots:span.unattached,currentRun:cutoff!==null,
  meaning:'aired=no: no attached slot within the retained history, not proof that the film was never shown'}};
}

const loadWatchlist=(env,run,query)=>loadTaste(env,run,query,async(_,authorities)=>{
 if(!authorities.watchlist.ok)return {refused:'watchlist_unavailable'};
 const used=usedFields(query),today=madridDay(Date.now()),coverage={};
 const ids=(await run(liveFilms(PersonFilmFacts.WATCHLIST_FILM_IDS_SQL)+' ORDER BY w.film_id')).map(row=>row.film_id);
 const watched=new Map((await run(WATCHED_SQL())).map(row=>[row.film_id,row.rating===null?null:Number(row.rating)]));
 let episodes=null,anticipated=null,predictions=null,aired=null;
 if(usesAny(used,{...ADD_FIELDS,daysOnList:1})){
  episodes=await addEpisodes(env,run);
  coverage.addDates=episodes?{state:'ok',eventsSince:episodes.since,unresolvedReferences:episodes.unresolved}:{state:'unavailable',reason:'events_unavailable'};
 }
 if(used.has('anticipated')){
  try{if(await FilmAnticipation.anticipationPresent(env))anticipated=new Set((await FilmAnticipation.listAnticipated(env)).map(item=>item.filmId));}catch{anticipated=null;}
  coverage.anticipated={state:anticipated?'ok':'unavailable'};
 }
 if(usesAny(used,PREDICTION_FIELDS)){
  predictions=await currentPredictions(env,run,ids);
  coverage.predictions=predictions?{state:'ok',withPrediction:[...predictions.values()].filter(Boolean).length}:{state:'unavailable',reason:'prediction_history_unavailable'};
 }
 if(usesAny(used,AIRING_FIELDS)){aired=await airings(run,ids);coverage.airing=aired.coverage;}
 // AIR-1272: the stored «rare guest» answer of the shared reader. `unknown` stays unknown (never `not_rare`); a filter on it refuses while the projection cannot answer.
 let rarity=null;
 if(used.has('rarity')){
  const answered=await AiringRarityRead.rarityStatuses(env,ids);
  if(!answered.available){
   if(query.filters.some(item=>item.field==='rarity'))return {refused:'filter_unavailable',message:'rarity cannot be read now: '+answered.reason};
   coverage.rarity={state:'unavailable',reason:answered.reason};
  }else{rarity=answered.films;coverage.rarity={state:'ok',known:[...rarity.values()].filter(value=>value!=='unknown').length};}
 }
 let addDatesKnown=0;
 const rows=ids.map(id=>{
  const open=episodes?.films.get(id)?.at(-1),added=open&&open.removed===null?open.added:null;
  if(added)addDatesKnown++;
  const prediction=predictions?.get(id),last=aired?.last?.get(id)??null,lastDate=last===null?null:madridDay(last);
  return {film_id:id,fields:{filmId:id,rarity:rarity&&rarity.get(id)!=='unknown'?rarity.get(id)??null:null,rating:watched.get(id)??null,viewing:watched.has(id)?'rewatch':'first',anticipated:anticipated?flag(anticipated.has(id)):null,
   ...addFields(added),daysOnList:added&&daysBetween(added,today),
   predictedRating:prediction?.predictedRating??null,probability4Plus:typeof prediction?.probability4Plus==='number'?prediction.probability4Plus:null,profileVersion:prediction?.profileVersion??null,confidence:prediction?.confidence??null,
   aired:lastDate!==null?'yes':aired?.complete?'no':null,lastAiredDate:lastDate,daysSinceAired:lastDate&&daysBetween(lastDate,today)}};
 });
 if(episodes)coverage.addDates.known=addDatesKnown;
 return {rows,coverage:{members:ids.length,...coverage}};
});

// One row per recorded add, a removed Film included: what happened after it. An open row that is not a member lost its removal Event.
const loadWatchlistAdds=(env,run,query)=>loadTaste(env,run,query,async(_,authorities)=>{
 if(!authorities.watchlist.ok)return {refused:'watchlist_unavailable'};
 if(!stageOpen((await run(STAGE_B_SQL))[0]))return {refused:'personal_unavailable'};
 const episodes=await addEpisodes(env,run);
 if(!episodes)return {refused:'events_unavailable'};
 const members=new Set((await run(liveFilms(PersonFilmFacts.WATCHLIST_FILM_IDS_SQL))).map(row=>row.film_id));
 const watched=new Set((await run(liveFilms(PersonFilmFacts.WATCHED_FILM_IDS_SQL))).map(row=>row.film_id));
 const viewings=grouping(await run(VIEWINGS_SQL()),'film_id');
 const diary=(await run(DIARY_SQL))[0]??null;
 const rows=[];
 for(const [id,list] of episodes.films)list.forEach((episode,index)=>{
  const seen=viewings.get(id)||[],next=list[index+1]?.added??null;
  const after=seen.find(item=>item.watched_date&&item.watched_date>=episode.added&&(next===null||item.watched_date<next));
  // A viewing without a date may be before or after the add.
  const undated=seen.some(item=>!item.watched_date)||watched.has(id)&&!seen.length;
  const viewing=seen.some(item=>item.watched_date&&item.watched_date<episode.added)?'rewatch':after?(after.rewatch==='true'?'rewatch':after.rewatch==='false'?'first':null):undated?null:'first';
  rows.push({film_id:id,fields:{filmId:id,...addFields(episode.added),removedDate:episode.removed,stillListed:flag(members.has(id)&&index===list.length-1&&episode.removed===null),
   viewing,watchedAfterAdd:after?'yes':undated?null:'no',watchedDate:after?.watched_date??null,daysToWatch:after?daysBetween(episode.added,after.watched_date):null}});
 });
 return {rows,coverage:{adds:rows.length,addDates:{state:'ok',eventsSince:episodes.since,unresolvedReferences:episodes.unresolved},
  diary:diary&&{newestWatchedDate:diary.newest,oldestWatchedDate:diary.oldest,reachedEnd:Number(diary.reachedEnd)===1}}};
});

// ---- dataset airings -----------------------------------------------------------------------------------------------------------------------------------------------------------
// The TV programme that has been on air (AIR-1131): one row per broadcast slot of the airing history (ADR 0298) and, for the last publication cycle, of the current run's started slots.
// History grows without end, so every read is bounded by a Madrid date window: the filters on `date` set it, the default is the last 7 days and no window is wider than 31.
const WINDOW_DEFAULT_DAYS=7,WINDOW_MAX_DAYS=31,SLOTS_MAX=200000,CHANNELS_LISTED_MAX=200;
const SLOT_COLUMNS='channel_id,start_ms,channel,basis,film_id,canonical_film_id';
const HISTORY_SLOTS_SQL='SELECT '+SLOT_COLUMNS+' FROM airing_history INDEXED BY airing_history_by_start WHERE start_ms>=? AND start_ms<? ORDER BY start_ms LIMIT ?';
const LIVE_SLOTS_SQL='SELECT '+SLOT_COLUMNS+' FROM published_epg_show INDEXED BY published_epg_show_by_generation WHERE programme_run_id=? AND start_ms>=? AND start_ms<? AND start_ms<=? ORDER BY start_ms LIMIT ?';
const HISTORY_SINCE_SQL='SELECT start_ms AS ms FROM airing_history INDEXED BY airing_history_by_start ORDER BY start_ms LIMIT 1';
// One seek per Film: its earliest retained slot. As in HISTORY_AIRED_SQL, a slot the current run lists under another film is not the history's.
const FIRST_AIRED_SQL='SELECT j.value AS film_id,(SELECT h.start_ms FROM airing_history h INDEXED BY airing_history_by_film WHERE h.canonical_film_id=j.value '
 +'AND NOT EXISTS (SELECT 1 FROM published_epg_show s INDEXED BY published_epg_show_by_generation WHERE s.programme_run_id=? AND s.start_ms=h.start_ms AND s.channel_id=h.channel_id AND s.film_id IS NOT h.film_id AND s.start_ms<=?) '
 +'ORDER BY h.start_ms LIMIT 1) AS first FROM json_each(?) j';
// The channels of the latest import that no policy excludes (owner override, then owner category, then provider category).
const CHANNELS_SQL='SELECT e.channel_id AS id,e.name AS name FROM epg_channel e LEFT JOIN epg_channel_category o ON o.category_key=e.owner_category_key LEFT JOIN epg_channel_category p ON p.category_key=e.category_key '
 +"WHERE e.last_seen_revision=(SELECT import_revision FROM epg_channel_revision WHERE id=1) AND COALESCE(e.override_policy,o.policy,p.policy,'known_only')<>'deny_all' ORDER BY e.channel_id";
const WEEKDAYS=['sun','mon','tue','wed','thu','fri','sat'];
const SLOT_FIELDS={date:{type:'date'},week:stringField,month:stringField,weekday:stringField,hour:numberField,channelId:stringField,channel:stringField,basis:stringField,attached:stringField,filmId:stringField,
 repeat:stringField,filmSeen:stringField,watchlist:stringField,watched:stringField,rating:numberField,find:stringField,...PREDICTION_FIELDS};

const shiftDay=(day,days)=>new Date(Date.parse(day)+days*86400000).toISOString().slice(0,10);
// The window of the filters on `date`; `ne` and `in` bound nothing and only filter inside it.
function slotWindow(filters,today){
 const lows=[],highs=[];
 for(const {field,op,value} of filters){
  if(field!=='date')continue;
  if(op==='eq'){lows.push(value);highs.push(value);}
  else if(op==='gte')lows.push(value);
  else if(op==='gt')lows.push(shiftDay(value,1));
  else if(op==='lastDays')lows.push(shiftDay(today,1-value));
  else if(op==='lte')highs.push(value);
  else if(op==='lt')highs.push(shiftDay(value,-1));
 }
 const to=highs.sort()[0]??today,from=lows.sort().at(-1)??shiftDay(to,1-WINDOW_DEFAULT_DAYS);
 if(from>to)return {refused:'invalid_arguments',message:'The date window is empty: from '+from+' to '+to+'.'};
 const days=daysBetween(from,to)+1;
 if(days>WINDOW_MAX_DAYS)return {refused:'window_too_wide',message:'airings reads at most '+WINDOW_MAX_DAYS+' days a call; the filters on date give '+from+' to '+to+'. Narrow them (gte and lte) and ask period by period.'};
 return {from,to,days,defaulted:lows.length===0};
}

// Calendar facts of a start, in Madrid; computed once per hour (the offset is a whole number of hours).
function slotClock(){
 const hours=new Map(),hourFormat=new Intl.DateTimeFormat('en-GB',{timeZone:'Europe/Madrid',hour:'2-digit',hourCycle:'h23'});
 return ms=>{
  const key=Math.floor(ms/3600000);
  let facts=hours.get(key);
  if(!facts){
   const date=madridDay(ms),weekday=new Date(date+'T00:00:00Z').getUTCDay();
   hours.set(key,facts={date,week:shiftDay(date,-((weekday+6)%7)),month:date.slice(0,7),weekday:WEEKDAYS[weekday],hour:Number(hourFormat.format(ms))});
  }
  return facts;
 };
}

// Channels with no attached slot in the window. A channel whose broadcasts were never identified leaves no history, so this is not proof that it shows no film.
async function channelCoverage(run,slots){
 let channels;
 try{channels=await run(CHANNELS_SQL);}catch{return {state:'unavailable'};}
 if(!channels.length)return {state:'unavailable'};
 const attached=new Set(),unattached=new Map();
 for(const slot of slots){if(slot.film)attached.add(slot.channel_id);else unattached.set(slot.channel_id,(unattached.get(slot.channel_id)||0)+1);}
 const without=channels.filter(channel=>!attached.has(channel.id));
 return {state:'ok',listed:channels.length,withAttachedFilm:channels.length-without.length,withoutAttachedFilm:without.length,
  withoutAttachedFilmButWithUnattachedSlots:without.filter(channel=>unattached.has(channel.id)).length,
  channels:without.slice(0,CHANNELS_LISTED_MAX).map(channel=>({channelId:channel.id,name:channel.name,unattachedSlots:unattached.get(channel.id)??0})),truncated:without.length>CHANNELS_LISTED_MAX,
  meaning:'withoutAttachedFilm: no slot attached to a film is recorded in the window (of every listed channel, whatever the other filters); not proof that the channel shows no films'};
}

async function loadAirings(env,run,query){
 const window=slotWindow(query.filters,madridDay(Date.now()));
 if(window.refused)return window;
 if((await FilmPersonAuthority.readAuthority(env))?.state!=='open')return {refused:'film_catalog_unavailable'};
 if(!(await run(PublishedEpg.AIRING_HISTORY_PROBE_SQL)).length)return {refused:'airing_history_unavailable'};
 const fromMs=OrchestrationPolicy.madridInstant(window.from,0,0),toMs=OrchestrationPolicy.madridInstant(shiftDay(window.to,1),0,0);
 // The run is named before the history is read: a publication in between only moves its slots into the history too.
 const current=(await run(EPG_RUN_SQL))[0]?.run??null;
 const cutoff=current===null?null:(await run('SELECT '+PublishedEpg.AIRING_HISTORY_CUTOFF+' AS ms',[current]))[0]?.ms??null;
 const history=await run(HISTORY_SLOTS_SQL,[fromMs,toMs,SLOTS_MAX+1]);
 const live=cutoff===null?[]:await run(LIVE_SLOTS_SQL,[current,fromMs,toMs,cutoff,SLOTS_MAX+1]);
 // One row per slot; for the same slot the current run wins over the history (ADR 0298).
 const bySlot=new Map();
 const slotKey=row=>row.channel_id+'\n'+row.start_ms;
 for(const row of history)bySlot.set(slotKey(row),row);
 // A live row not attached yet keeps the canonical Film the history holds for the same film, as the capture writer does.
 for(const row of live){
  const key=slotKey(row),kept=bySlot.get(key);
  if(row.canonical_film_id===null&&kept?.film_id===row.film_id)row.canonical_film_id=kept.canonical_film_id;
  bySlot.set(key,row);
 }
 if(history.length>SLOTS_MAX||live.length>SLOTS_MAX||bySlot.size>SLOTS_MAX)return {refused:'result_too_large',message:'Over '+SLOTS_MAX+' slots in the window: use fewer days.'};
 const slots=[...bySlot.values()];
 history.length=0;live.length=0;bySlot.clear();

 const stored=JSON.stringify([...new Set(slots.map(slot=>slot.canonical_film_id).filter(Boolean))]);
 const moved=new Map((await run(REDIRECTS_FROM_SQL,[stored])).map(row=>[row.from_id,row.to_film_id]));
 for(const slot of slots)slot.film=slot.canonical_film_id===null?null:moved.get(slot.canonical_film_id)??slot.canonical_film_id;
 const ids=[...new Set(slots.map(slot=>slot.film).filter(Boolean))];

 const used=usedFields(query),coverage={};
 const first=new Map();
 if(used.has('repeat')||used.has('filmSeen')){
  const survivor=new Map((await run(REDIRECTS_TO_SQL,[JSON.stringify(ids)])).map(row=>[row.from_id,row.to_film_id]));
  for(const row of await run(FIRST_AIRED_SQL,[current,cutoff,JSON.stringify([...ids,...survivor.keys()])])){
   const id=survivor.get(row.film_id)??row.film_id;
   if(row.first!==null)first.set(id,Math.min(row.first,first.get(id)??row.first));
  }
  // A Film known only from the current run starts with its first slot here.
  for(const slot of slots)if(slot.film)first.set(slot.film,Math.min(slot.start_ms,first.get(slot.film)??slot.start_ms));
 }
 let authorities=null,members=null,watched=null,predictions=null;
 const find=used.has('find');
 if(find||used.has('watchlist')||used.has('watched')||used.has('rating')){
  authorities=await PersonFilmFacts.readFactAuthorities(env);
  if(find||used.has('watchlist')){
   if(authorities.watchlist.ok)members=new Set((await run(liveFilms(PersonFilmFacts.WATCHLIST_FILM_IDS_SQL))).map(row=>row.film_id));
   coverage.watchlist={state:members?'ok':'unavailable'};
  }
  if(find||used.has('watched')||used.has('rating')){
   if(authorities.personal.ok)watched=new Map((await run(WATCHED_SQL())).map(row=>[row.film_id,row.rating===null?null:Number(row.rating)]));
   coverage.personal={state:watched?'ok':'unavailable'};
  }
 }
 if(find||usesAny(used,PREDICTION_FIELDS)){
  predictions=await currentPredictions(env,run,ids);
  coverage.predictions=predictions?{state:'ok',films:ids.length,withPrediction:[...predictions.values()].filter(Boolean).length}:{state:'unavailable',reason:'prediction_history_unavailable'};
 }
 // A Find of the Finds page: found by Discovery, not on the Watchlist, not watched, its current prediction over the floor. Unknown until a fact settles it.
 const home=find?await findsHomeRules(env):null;
 const findOf=(basis,member,seen,prediction)=>{
  if(basis!==null&&basis!=='discovery'&&basis!=='owner'||member==='yes'||seen==='yes'||prediction&&(!prediction.confidence||!availableStrong(prediction,home)))return 'no';
  return basis===null||member===null||seen===null||!prediction?null:'yes';
 };

 // A row carries only the fields the query names: a month is over 100,000 slots.
 const clock=slotClock(),named=[...used];
 let attached=0;
 const rows=slots.map(slot=>{
  const id=slot.film,member=id&&members?flag(members.has(id)):null,seen=id&&watched?flag(watched.has(id)):null,prediction=id?predictions?.get(id)??null:null,start=id?first.get(id)??null:null;
  if(id)attached++;
  const facts={...clock(slot.start_ms),channelId:slot.channel_id,channel:slot.channel,basis:slot.basis,attached:flag(!!id),filmId:id,
   repeat:start===null?null:flag(slot.start_ms>start),filmSeen:start===null?null:start<fromMs?'known':'new',
   watchlist:member,watched:seen,rating:id?watched?.get(id)??null:null,find:find&&id?findOf(slot.basis,member,seen,prediction):null,
   predictedRating:prediction?.predictedRating??null,probability4Plus:typeof prediction?.probability4Plus==='number'?prediction.probability4Plus:null,profileVersion:prediction?.profileVersion??null,confidence:prediction?.confidence??null};
  const row={};
  for(const name of named)row[name]=facts[name];
  return row;
 });
 if(used.has('channel')||used.has('channelId'))coverage.channels=await channelCoverage(run,slots);
 const since=(await run(HISTORY_SINCE_SQL))[0]?.ms??null;
 return {rows,meta:{window:{from:window.from,to:window.to,days:window.days,defaulted:window.defaulted,maxDays:WINDOW_MAX_DAYS},dataSince:{history:since===null?null:madridDay(since)},
   coverage:{slots:rows.length,attached,unattached:rows.length-attached,films:ids.length,currentRun:cutoff!==null,...coverage,
    meaning:'slots listed by a publication at or after their start, not proof of broadcast; only slots attached to a film (or once matched to one) are recorded; repeat and filmSeen compare with the retained history only'}},
  finish:async()=>authorities&&!PersonFilmFacts.sameFactAuthorities(authorities,await PersonFilmFacts.readFactAuthorities(env))?'facts_moved':null};
}

const DATASETS={prediction_outcomes:{fields:OUTCOME_FIELDS,load:loadPredictionOutcomes},films:{fields:FILMS_FIELDS,load:loadFilms},viewings:{fields:VIEWINGS_FIELDS,load:loadViewings},
 watchlist:{fields:WATCHLIST_FIELDS,load:loadWatchlist},watchlist_adds:{fields:ADDS_FIELDS,load:loadWatchlistAdds},airings:{fields:SLOT_FIELDS,load:loadAirings}};

// ---- tool -----------------------------------------------------------------------------------------------------------------------------------------------------------------------
const reply=payload=>({result:{content:[{type:'text',text:JSON.stringify(payload)}],structuredContent:payload}});
const refuse=(reason,extra={})=>({result:{content:[{type:'text',text:JSON.stringify({error:reason,...extra})}],structuredContent:{error:reason,...extra},isError:true}});

async function analyticsQuery(args,{env}){
 const dataset=Object.hasOwn(DATASETS,args.dataset)?DATASETS[args.dataset]:null;
 if(!dataset)return refuse('invalid_arguments',{message:'dataset must be one of '+Object.keys(DATASETS).join(', ')+'.'});
 let query;
 try{query=parseQuery(args,dataset.fields);}catch(error){if(error instanceof QueryInvalid)return refuse('invalid_arguments',{message:error.message});throw error;}
 const db=FilmPersonAuthority.database(env);
 let rowsRead=0;
 const run=async(statement,params=[])=>{const answer=await FilmRemoval.removalAware(sql=>db.prepare(sql(statement)).bind(...params).all());if(!answer||answer.success===false||!Array.isArray(answer.results))throw new Error('analytics_read_failed');rowsRead+=Number(answer.meta?.rows_read)||0;return answer.results;};
 const loaded=await dataset.load(env,run,query);
 if(loaded.refused)return refuse(loaded.refused,loaded.message?{message:loaded.message}:{});
 const {kept,unknown}=applyFilters(loaded.rows,query.filters,days=>OrchestrationPolicy.madridDayKey(Date.now()-(days-1)*86400000));
 const result=query.groupBy.length?grouped(kept,query):null;
 if(result?.tooLarge)return refuse('result_too_large',{message:'Over '+GROUP_KEYS_MAX+' groups: use fewer groupBy fields or filters.'});
 const moved=loaded.finish?await loaded.finish(result):null;
 if(moved)return refuse(moved);
 const body={dataset:args.dataset,total:measured(kept,query.metrics),...(result?{groups:result.groups,totalGroups:result.totalGroups}:{}),unknown:{filters:unknown,...(result?{groupBy:result.unknown}:{})},...loaded.meta,work:{rowsRead}};
 if(new TextEncoder().encode(JSON.stringify(body)).length>RESULT_MAX_BYTES)return refuse('result_too_large',{message:'Use a smaller limit or fewer metrics.'});
 return reply(body);
}

const items=(properties,required,maxItems)=>({type:'array',maxItems,items:{type:'object',properties,required,additionalProperties:false}});
const fieldNames=[...new Set(Object.values(DATASETS).flatMap(dataset=>Object.keys(dataset.fields)))];
const fieldName={type:'string',enum:fieldNames};
mcpPublish('/mcp/site',{tools:[{
 definition:{name:'analytics_query',title:'Analytics query',
  description:'Read-only statistics over a named dataset: filter, group by up to two fields, compute metrics. Dataset films: one row per watched film with its current rating; dataset viewings: one row per viewing with the rating of that Diary entry. Both have releaseYear, decade, runtime, runtimeBucket, genre, genreCombination, director and actor (all credited cast); director and actor groups carry `names`. Country is not stored. avg ignores unrated rows: ask countKnown_rating for the number behind it. stddev is the sample deviation, null below two values. Dataset prediction_outcomes: the first dated viewing of each film against the latest prediction generated before that day (Europe/Madrid); rewatches and ratings without a date are excluded and counted in `exclusions`. error = actual minus predicted, so positive `bias` means the prediction was too low. The actual rating is the rating of the Diary entry; a viewing without one is excluded (noRatingAtEntry). Fingerprint fields (mood, plotMechanic, execution.*, sourceBasis: metadata, model_knowledge, web_research or mixed) come from the fingerprint bound to that prediction version; where the history is still the legacy one they are unknown unless the current fingerprint is the one it used, and sourceBasis is unknown. Every group has its n; small n proves little. Unknown values are in no group and counted under `unknown`; a filter drops them. Filter ops: eq, ne, in; numbers and dates also gt, gte, lt, lte; dates also lastDays. calibration needs 30 outcomes; mae, bias, exactMatchRate and calibration exist only for prediction_outcomes. Dataset watchlist: one row per film now on the Watchlist, with the film facts of films plus rating, viewing (first: no watched mark; rewatch), anticipated, addedDate and daysOnList (from the Events: the day the sync observed the add, not the day it was made on Letterboxd; a sync Event keeps at most 100 adds and 100 removals; unknown when no add is recorded), predictedRating, probability4Plus, confidence, profileVersion, aired, lastAiredDate, daysSinceAired, rarity (rare or not_rare by the «rare guest» rule; unknown is not not_rare; a filter on it is refused while unavailable). Airing facts cover only the retained airing history: aired=no is not "never shown", and while the history is not available they are unknown (see coverage.airing). Dataset watchlist_adds: one row per recorded add, removed films included, with daysToWatch (to the first dated viewing on or after the add), watchedAfterAdd, viewing, stillListed, removedDate. Dataset airings: the TV programme that has been on air, one row per broadcast slot (channel and start), with date, week (its Monday), month, weekday (mon..sun), hour (all Europe/Madrid), channelId, channel, basis, attached, filmId, repeat (the film had an earlier retained slot), filmSeen (new: first retained slot inside the window; known: before it), watchlist, watched, rating, find (a Find of the Finds page by current facts), predictedRating, probability4Plus, confidence, profileVersion. It always reads a date window: filters on date (eq, gt, gte, lt, lte, lastDays) set it, default the last 7 days, at most 31 days; the answer states it in `window`. Unique films: countDistinct filmId; repeat share: group by repeat; channels without films: group or filter by channelId and read coverage.channels. The history is short (dataSince) and is not proof of broadcast; unattached slots are unknown, never zero. Metric names in having and sort: the op, or op_field (avg_actualRating), and n.',
  inputSchema:{type:'object',properties:{
   dataset:{type:'string',enum:Object.keys(DATASETS)},
   filters:items({field:fieldName,op:{type:'string',enum:['eq','ne','in',...COMPARE,'lastDays']},value:{}},['field','op','value'],FILTERS_MAX),
   groupBy:{type:'array',maxItems:GROUPS_BY_MAX,items:fieldName},
   metrics:items({op:{type:'string',enum:METRIC_OPS},field:fieldName},['op'],METRICS_MAX),
   having:items({metric:{type:'string'},op:{type:'string',enum:['eq',...COMPARE]},value:{type:'number'}},['metric','op','value'],HAVING_MAX),
   sort:items({by:{type:'string'},dir:{type:'string',enum:['asc','desc']}},['by'],SORT_MAX),
   limit:{type:'integer',minimum:1,maximum:LIMIT_MAX,description:'Groups returned, default 50.'},
  },required:['dataset'],additionalProperties:false},
  annotations:MCP_READ},
 handler:async(args,context)=>{try{return await analyticsQuery(args,context);}catch{return refuse('analytics_unavailable');}},
}]});
