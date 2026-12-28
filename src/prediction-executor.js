// ADR 0318 (AIR-1232): the Worker prediction executor. It is a client of the existing film.id batch contract (start, submit, complete) and owns no second write path or queue.
// DISABLED BY DEFAULT: the variable PREDICTION_EXECUTOR is absent. `shadow` computes and returns results without writing predictions, facts or collections (the spend it causes is recorded); `on` commits.
// Nothing creates an instance of its Workflow: no cron, no route.
import {backgroundHeld} from './background-pause.js';
import {costOf,readReply} from './person-enrichment-ai.js';
import {sha256Hex} from './sha256-sync.js';
import {canonicalJson} from './catalog-enrichment-plan.js';
import {recordSpend,readSeriesFilmIds,readSpend,readResearch,writeFilmCollection,writeResearch} from './prediction-research-store.js';
import {EXECUTOR_MODEL,FACTS_SYSTEM,PREDICT_SYSTEM,buildFingerprint,buildPrediction,parseAnswer,usableFacts} from './prediction-executor-prompt.js';
import {SEARCH_USD,SourceStop,readCollectionBacklog,readExamples,readTmdbMovie,readWikipedia,searchWeb,tmdbIdOf} from './prediction-executor-sources.js';

export const EXECUTOR_PROMPT_VERSION='px-1';
export const FIRST_MONTH_LIMIT_USD=50,MONTH_LIMIT_USD=20;
export const DEFAULT_SIZE=5,MAX_SIZE=10,COLLECTION_PAGE=200;
// Charged when the provider reports no usage, so an unmeasured call still counts against the limit.
const UNMEASURED_CALL_USD=0.002,HEADROOM_USD=0.01;

export const executorMode=env=>env?.PREDICTION_EXECUTOR==='on'||env?.PREDICTION_EXECUTOR==='shadow'?env.PREDICTION_EXECUTOR:'off';
export async function spendState(env,now){
 const spend=await readSpend(env,now);
 if(!spend)return {allowed:false,reason:'schema_missing'};
 const limit=spend.firstMonth===null||spend.firstMonth===spend.month?FIRST_MONTH_LIMIT_USD:MONTH_LIMIT_USD;
 return {allowed:spend.usd+HEADROOM_USD<=limit,reason:'spend_limit',usd:spend.usd,limit};
}

// One model call, asked at most twice for a readable JSON object. Every paid attempt is recorded.
async function ask(env,now,messages,usable,maxTokens){
 for(const temperature of [0,0.3]){
  let output;
  try{output=await env.AI.run(EXECUTOR_MODEL,{messages,max_completion_tokens:maxTokens,temperature,chat_template_kwargs:{enable_thinking:false}});}
  catch(error){throw new SourceStop(/quota|neuron|limit|429|3036|4006/i.test(String(error?.message))?'quota':'model_unavailable');}
  const cost=costOf(EXECUTOR_MODEL,output?.usage??output?.result?.usage);
  await recordSpend(env,{service:'model',usd:cost.known?cost.usd:UNMEASURED_CALL_USD,now:now()});
  const answer=parseAnswer(readReply(output).raw);
  if(answer&&usable(answer))return answer;
 }
 return null;
}

// One Film of a started run: research, facts, prediction, shaped as one item of the submit contract.
export async function computeFilm(env,{film,profile,filmId,write,now,fetchImpl=fetch}){
 const metadata=film.modelMetadata||{},tmdbId=tmdbIdOf(metadata),failure={filmId:film.filmId,prediction:{}};
 const inputDigest=sha256Hex(canonicalJson({prompt:EXECUTOR_PROMPT_VERSION,title:metadata.title??null,original:metadata.original??null,year:metadata.year??null,synopsis:metadata.synopsis??null,directors:metadata.directors??null,actors:metadata.actors??null}));
 const tmdb=await readTmdbMovie(env,tmdbId,fetchImpl);
 if(write&&tmdb.known)await writeFilmCollection(env,{filmId,tmdbId,collectionId:tmdb.collectionId,now:now()});
 let research=await readResearch(env,filmId);
 if(!research||research.inputDigest!==inputDigest||research.model!==EXECUTOR_MODEL){
  const wiki=tmdb.known?await readWikipedia(tmdb,fetchImpl):{ref:null,text:''};
  const web=await searchWeb(env.AI,metadata);
  await recordSpend(env,{service:'search',usd:SEARCH_USD,now:now()});
  const excerpts=web.map((row,index)=>'['+(index+1)+'] '+row.title+': '+row.text).join('\n');
  const facts=await ask(env,now,[{role:'system',content:FACTS_SYSTEM},{role:'user',content:'ФИЛЬМ:\n'+JSON.stringify(metadata)+'\nВИКИПЕДИЯ:\n'+(wiki.text||'(нет)')+'\nВЫДЕРЖКИ:\n'+(excerpts||'(нет)')}],usableFacts,1600);
  if(!facts)return {item:failure,failed:'facts_unreadable'};
  const sources={wiki:wiki.ref,wikiChars:wiki.text.length,web:web.map(row=>row.url),webChars:web.reduce((total,row)=>total+row.text.length,0)};
  // the stored row holds the URL list; which of them is the article, and how much text was read, travel with the facts
  research={facts:{...facts,read:{wiki:sources.wiki,wikiChars:sources.wikiChars,webChars:sources.webChars}},sources:[wiki.ref,...sources.web].filter(Boolean)};
  if(write)await writeResearch(env,{filmId,inputDigest,model:EXECUTOR_MODEL,...research,now:now()});
 }
 const {read,...facts}=research.facts,sources={...read,web:research.sources.filter(url=>url!==read?.wiki)},built=buildFingerprint(facts,sources),reuse=film.plan==='prediction_only',fingerprint=reuse?film.fingerprint:built;
 const examples=await readExamples(env,filmId,await readSeriesFilmIds(env,filmId));
 // the target must not come back through the profile's anchor films
 const own=new Set([metadata.title,metadata.original].filter(Boolean).map(title=>String(title).toLowerCase()));
 const body={...profile.body,anchorFilms:(profile.body?.anchorFilms||[]).filter(anchor=>!own.has(String(anchor.title).toLowerCase()))};
 const plot={setup:facts.setup,goals:facts.goals,events:facts.events,scenes:facts.scenes,ending:facts.ending,tone:facts.tone,execution:fingerprint?.execution,plotMechanics:fingerprint?.plotMechanics};
 const answer=await ask(env,now,[{role:'system',content:PREDICT_SYSTEM},{role:'user',content:'ПРОФИЛЬ ВКУСА:\n'+JSON.stringify(body)+'\nОЦЕНКИ ДРУГИХ ЧАСТЕЙ СЕРИИ:\n'+JSON.stringify(examples.series)+'\nОЦЕНКИ ПОХОЖИХ ФИЛЬМОВ:\n'+JSON.stringify(examples.similar)+'\nФИЛЬМ:\n'+JSON.stringify(metadata)+'\nФАКТЫ:\n'+JSON.stringify(plot)}],candidate=>Number.isFinite(Number(candidate.predictedRating)),1800);
 const predicted=buildPrediction(answer,{facts,sources,confidence:built.confidence,model:EXECUTOR_MODEL});
 if(!predicted)return {item:failure,failed:'prediction_unreadable'};
 return {item:{filmId:film.filmId,...(reuse?{}:{fingerprint}),...predicted}};
}

const STEP={retries:{limit:1,delay:'30 seconds'},timeout:'10 minutes'};
const plain=id=>String(id).replaceAll('--',':');

// `ports` (src/enrichment.js `predictionExecutorPorts`): `post(path,body)` is the batch API, `shadowPlan(size)` the read-only selection with its model view, `validate(item,film)` the submit's pure validators.
export async function runPredictionExecutor(env,payload,step,ports,{fetchImpl=fetch,now=()=>new Date().toISOString()}={}){
 if(payload?.task==='collections')return backfillCollections(env,payload,step,{fetchImpl,now});
 const mode=executorMode(env);
 if(mode==='off')return {status:'off'};
 const write=mode==='on';
 if(await step.do('pause',STEP,async()=>!!await backgroundHeld(env,'predictions')))return {status:'paused',reason:'background_paused'};
 const money=await step.do('spend',STEP,()=>spendState(env,now()));
 if(!money.allowed)return {status:'paused',reason:money.reason};
 const size=Number.isInteger(payload?.size)&&payload.size>=1&&payload.size<=MAX_SIZE?payload.size:DEFAULT_SIZE;
 const key=('executor-'+String(payload?.key||'manual').replace(/[^A-Za-z0-9._:-]/g,'-')).slice(0,100).padEnd(16,'0');
 const plan=await step.do('start',STEP,()=>write?ports.post('/api/enrichment/batch/start',{scope:'watchlist_all',mode:'queued',trigger:'scheduled',manifestSize:size,invocationKey:key}):ports.shadowPlan(size));
 if(!plan.films?.length)return {status:'idle',reason:plan.reason||plan.status||'no_films'};
 const run=write?{runId:plan.runId,epoch:plan.lease.epoch}:null;
 const results=[];let stop=null;
 for(const [index,film] of plan.films.entries()){
  const out=await step.do('film-'+index,STEP,async()=>{
   if(await backgroundHeld(env,'predictions'))return {stop:'background_paused'};
   if(!(await spendState(env,now())).allowed)return {stop:'quota'};
   try{
    if(write)await ports.post('/api/enrichment/heartbeat',{runId:run.runId});
    const computed=await computeFilm(env,{film,profile:plan.profile,filmId:plain(film.filmId),write,now,fetchImpl});
    if(!write)return {filmId:film.filmId,failed:computed.failed??null,issues:computed.failed?[]:ports.validate(computed.item,film),prediction:computed.item.prediction,basis:computed.item.assessment?.ratingBasis??null};
    const answer=await ports.post('/api/enrichment/batch/submit',{...run,items:[computed.item]});
    return {filmId:film.filmId,status:answer.results?.[0]?.status??answer.reason??answer.code??'unknown',...(answer.mustComplete?{stop:answer.stopReason||'storage_error'}:{})};
   }catch(error){
    // a source or model that cannot answer stops the run: the Film is left unsubmitted, so no retry attempt is consumed
    if(error?.name==='SourceStop')return {stop:error.reason};
    throw error;
   }
  });
  if(out.filmId)results.push(out);
  if(out.stop){stop=out.stop;break;}
 }
 if(write)await step.do('complete',STEP,()=>ports.post('/api/enrichment/complete',{runId:run.runId,...(stop&&stop!=='background_paused'?{reason:stop}:{})}));
 return {status:stop?'stopped':'done',mode,...(stop?{reason:stop}:{}),...(run?{runId:run.runId}:{}),results};
}

// AIR-1231: the bounded collection backfill of existing Films, behind its own variable. `after` continues from the previous answer.
export async function backfillCollections(env,payload,step,{fetchImpl=fetch,now=()=>new Date().toISOString()}={}){
 if(env?.PREDICTION_COLLECTION_BACKFILL!=='on')return {status:'off'};
 const limit=Number.isInteger(payload.limit)&&payload.limit>=1&&payload.limit<=COLLECTION_PAGE?payload.limit:COLLECTION_PAGE;
 return step.do('collections',STEP,async()=>{
  if(!await readSpend(env,now()))return {status:'paused',reason:'schema_missing'};
  const rows=await readCollectionBacklog(env,{after:typeof payload.after==='string'?payload.after:'',limit});
  let written=0,unknown=0,after=null;
  for(const row of rows){
   const movie=/^\d+$/.test(row.tmdb_id)?await readTmdbMovie(env,row.tmdb_id,fetchImpl):{known:false};
   // a rate limit ends the page before this Film; anything else unobserved is skipped and left for a later pass
   if(movie.status===429)return {status:'rate_limited',written,unknown,after};
   if(movie.known){await writeFilmCollection(env,{filmId:row.film_id,tmdbId:row.tmdb_id,collectionId:movie.collectionId,now:now()});written++;}else unknown++;
   after=row.film_id;
  }
  return {status:rows.length<limit?'complete':'more',written,unknown,after};
 });
}
