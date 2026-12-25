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
  }else must(item.field===undefined,'metrics: '+item.op+' takes no field.');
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
const VIEWINGS_SQL='SELECT film_id,watched_date,viewings,rating_at_entry,rewatch,rewatch_rows FROM personal_viewing ORDER BY film_id,watched_date,viewing_key';
const RATINGS_SQL="SELECT film_id FROM personal_fact WHERE kind='rating' AND value IS NOT NULL";
const CLAIMS_SQL="SELECT film_id,scheme,value FROM film_external_id WHERE film_id IN (SELECT value FROM json_each(?)) AND trusted=1 AND conflicting=0 AND scheme IN ('tmdb','letterboxd') ORDER BY film_id,scheme DESC,value";
const GENRES_SQL='SELECT film_id,genres_json FROM film_metadata WHERE film_id IN (SELECT value FROM json_each(?))';
const DIARY_SQL='SELECT newest_watched_date AS newest,oldest_watched_date AS oldest,reached_end AS reachedEnd FROM personal_diary_cursor WHERE id=1';
// One genre has several stored spellings: the normalisation of film_search.
const genreNames=json=>[...new Set(FilmSearchReader.genresOf(json).map(FilmSearchReader.genreKey))];
const EXECUTION_TRAITS=['plot_engine','pace','stakes','decision_logic','protagonist_competence','opposition_competence','problem_solving','plan_counterplan_strength','multi_party_goals','chemistry','payoff','ending_quality','technical_plausibility','action_readability','hero_vulnerability'];
const numberField={type:'number'},stringField={type:'string'};
const OUTCOME_FIELDS={
 filmId:stringField,watchedDate:{type:'date'},watchedMonth:stringField,watchedYear:numberField,actualRating:numberField,predictedRating:numberField,probability4Plus:numberField,error:numberField,absError:numberField,
 genre:stringField,profileVersion:numberField,confidence:stringField,mood:stringField,plotMechanic:stringField,...Object.fromEntries(EXECUTION_TRAITS.map(name=>['execution.'+name,stringField])),
};
function traitsOf(features){
 const traits={mood:[...canonicalMoodFacet(features).moodIds],plotMechanic:Array.isArray(features?.plotMechanics)?features.plotMechanics:[]};
 for(const name of EXECUTION_TRAITS){const value=features?.execution?.[name];traits['execution.'+name]=typeof value==='string'&&value!=='unknown'?value:null;}
 return traits;
}
const NO_TRAITS=()=>({mood:[],plotMechanic:[],...Object.fromEntries(EXECUTION_TRAITS.map(name=>['execution.'+name,null]))});
const storageKey=claim=>claim.scheme==='tmdb'?(/^[1-9]\d{0,11}$/.test(claim.value)?'tmdb_'+claim.value:null):claim.value;
const grouping=(rows,key)=>{const out=new Map();for(const row of rows){if(!out.has(row[key]))out.set(row[key],[]);out.get(row[key]).push(row);}return out;};
const stageOpen=row=>!!row&&row.state==='open'&&row.flip!=null&&Number(row.generation)===Number(row.flip);

async function loadPredictionOutcomes(env,run){
 const gate=await FilmPersonAuthority.readAuthority(env);
 if(gate?.state!=='open')return {refused:'film_catalog_unavailable'};
 const authorities=await PersonFilmFacts.readFactAuthorities(env);
 const diaryStage=(await run(STAGE_B_SQL))[0];
 if(!authorities.personal.ok||!stageOpen(diaryStage))return {refused:'personal_unavailable'};
 // Version history is read by the legacy storage ids. The `film_id` route keeps it in the relational tables, which this reader does not read (ADR 0245): it refuses there.
 if(await viewPredictionSelect(env))return {refused:'prediction_history_unavailable'};
 const [headSql,headParams]=PredictionD1.filmPredictionHeadStatement();
 if(!PredictionD1.filmPredictionHead((await run(headSql,headParams))[0]).authoritative)return {refused:'prediction_history_unavailable'};

 const viewings=grouping(await run(VIEWINGS_SQL),'film_id');
 const rated=(await run(RATINGS_SQL)).map(row=>row.film_id);
 const ids=JSON.stringify([...viewings.keys()]);
 const keys=new Map();
 for(const claim of await run(CLAIMS_SQL,[ids])){const key=storageKey(claim);if(key)keys.set(claim.film_id,[...(keys.get(claim.film_id)||[]),key]);}
 const storageIds=[...new Set([...keys.values()].flat())];
 const versions=grouping(await run(...PredictionD1.predictionVersionsStatement(storageIds)),'storageId');
 const fingerprints=new Map((await run(...PredictionD1.predictionFingerprintsStatement(storageIds))).map(row=>[row.storageId,row]));
 const genres=new Map((await run(GENRES_SQL,[ids])).map(row=>[row.film_id,genreNames(row.genres_json)]));
 // Earliest kept version of a viewed Film, out of the rows already read.
 const since=[...versions.values()].flat().reduce((min,item)=>Number.isFinite(Date.parse(item.generatedAt))&&(min===null||item.generatedAt<min)?item.generatedAt:min,null);
 const diary=(await run(DIARY_SQL))[0]??null;
 if(!PersonFilmFacts.sameFactAuthorities(authorities,await PersonFilmFacts.readFactAuthorities(env)))return {refused:'facts_moved'};

 const excluded={rewatchViewings:0,undatedViewings:0,undatedRatings:0,noRatingAtEntry:0,noPrediction:0,noPredictionBeforeWatch:0};
 const rows=[],coverage={firstViewings:0,rewatchUnknown:0,withTraits:0};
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
  const all=(keys.get(filmId)||[]).flatMap(key=>versions.get(key)||[]).filter(item=>typeof item.predictedRating==='number'&&Number.isFinite(Date.parse(item.generatedAt)));
  if(!all.length){excluded.noPrediction++;continue;}
  const dayStart=OrchestrationPolicy.madridInstant(date,0,0);
  let version=null;
  for(const item of all){const at=Date.parse(item.generatedAt);if(at<dayStart&&(!version||at>Date.parse(version.generatedAt)))version=item;}
  if(!version){excluded.noPredictionBeforeWatch++;continue;}
  // Traits describe the version only when the current fingerprint is the one it was made from.
  const fingerprint=(keys.get(filmId)||[]).map(key=>fingerprints.get(key)).find(item=>item&&version.fingerprintHash&&item.fingerprintHash===version.fingerprintHash);
  let features=null;
  try{features=fingerprint?JSON.parse(fingerprint.features):null;}catch{features=null;}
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
const WATCHED_SQL=()=>"SELECT w.film_id AS film_id,(SELECT r.value FROM personal_fact r WHERE r.film_id=w.film_id AND r.kind='rating') AS rating FROM ("+PersonFilmFacts.WATCHED_FILM_IDS_SQL+') w ORDER BY w.film_id';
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
async function nameGroups(run,groups,fields){
 const ids=[...new Set(groups.flatMap(group=>fields.map(field=>group.key[field])))];
 if(!ids.length)return;
 // The alias is k: the name facts SQL has its own `j`.
 const sql='SELECT k.value AS person_id,'+FilmPersonAuthority.PERSON_NAME_FACTS_SQL('k.value')+' AS name_facts,'+FilmPersonAuthority.PERSON_ORIGINAL_SQL('k.value')+' AS original FROM json_each(?) k';
 const names=new Map((await run(sql,[JSON.stringify(ids)])).map(row=>[row.person_id,CanonicalPersonReadModel.canonicalCreditName(row,LocalizationSources.declaredLanguage).name??null]));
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
 const personal=await own(run);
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
   if(result&&named.length)await nameGroups(run,result.groups,named);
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
 for(const item of await run(VIEWINGS_SQL)){
  const date=item.watched_date??null;
  const row={film_id:item.film_id,fields:{filmId:item.film_id,watchedDate:date,watchedMonth:date&&date.slice(0,7),watchedYear:date&&Number(date.slice(0,4)),
   ratingAtEntry:item.rating_at_entry===null?null:Number(item.rating_at_entry),rewatch:item.rewatch==='unknown'?null:item.rewatch}};
  for(let n=0;n<item.viewings;n++)rows.push(row);
 }
 const diary=(await run(DIARY_SQL))[0]??null;
 return {rows,coverage:{viewings:rows.length,diary:diary&&{newestWatchedDate:diary.newest,oldestWatchedDate:diary.oldest,reachedEnd:Number(diary.reachedEnd)===1}}};
});

const DATASETS={prediction_outcomes:{fields:OUTCOME_FIELDS,load:loadPredictionOutcomes},films:{fields:FILMS_FIELDS,load:loadFilms},viewings:{fields:VIEWINGS_FIELDS,load:loadViewings}};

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
 const run=async(sql,params=[])=>{const answer=await db.prepare(sql).bind(...params).all();if(!answer||answer.success===false||!Array.isArray(answer.results))throw new Error('analytics_read_failed');rowsRead+=Number(answer.meta?.rows_read)||0;return answer.results;};
 const loaded=await dataset.load(env,run,query);
 if(loaded.refused)return refuse(loaded.refused);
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
  description:'Read-only statistics over a named dataset: filter, group by up to two fields, compute metrics. Dataset films: one row per watched film with its current rating; dataset viewings: one row per viewing with the rating of that Diary entry. Both have releaseYear, decade, runtime, runtimeBucket, genre, genreCombination, director and actor (all credited cast); director and actor groups carry `names`. Country is not stored. avg ignores unrated rows: ask countKnown_rating for the number behind it. stddev is the sample deviation, null below two values. Dataset prediction_outcomes: the first dated viewing of each film against the latest prediction generated before that day (Europe/Madrid); rewatches and ratings without a date are excluded and counted in `exclusions`. error = actual minus predicted, so positive `bias` means the prediction was too low. The actual rating is the rating of the Diary entry; a viewing without one is excluded (noRatingAtEntry). Fingerprint fields (mood, plotMechanic, execution.*) are unknown unless the current fingerprint is the one the prediction used. Every group has its n; small n proves little. Unknown values are in no group and counted under `unknown`; a filter drops them. Filter ops: eq, ne, in; numbers and dates also gt, gte, lt, lte; dates also lastDays. calibration needs 30 outcomes. Metric names in having and sort: the op, or op_field (avg_actualRating), and n.',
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
