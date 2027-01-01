// ADR 0318 (AIR-1232): the Worker prediction executor. It is a client of the existing film.id batch contract (start, submit, complete) and owns no second write path or queue.
// DISABLED BY DEFAULT: the variable PREDICTION_EXECUTOR is absent. `shadow` computes and returns results without writing predictions, facts or collections (the spend it causes is recorded); `on` commits.
// Continuous work (`on` only): the fast recovery cron calls `ensurePredictionExecutor`, and a portion that made progress creates its successor. No route creates an instance.
import {backgroundHeld} from './background-pause.js';
import {d1ErrorClass} from './d1-cost.js';
import {costOf,readReply} from './person-enrichment-ai.js';
import {sha256Hex} from './sha256-sync.js';
import {canonicalJson} from './catalog-enrichment-plan.js';
import {adjustSpend,recordSpend,readSeriesFilmIds,readSpend,readResearch,writeFilmCollection,writeResearch} from './prediction-research-store.js';
import {EXECUTOR_MODEL,FACTS_SYSTEM,PREDICT_SYSTEM,buildFingerprint,buildPrediction,cleanFacts,parseAnswer,predictionFacts,scrubTarget,usableFacts,verifyFacts,withoutTarget} from './prediction-executor-prompt.js';
import {SEARCH_USD,SourceStop,WEB_MAX_CHARS,readCollectionBacklog,readExamples,readTmdbMovie,readWikipedia,searchWeb,tmdbIdOf,within} from './prediction-executor-sources.js';
import {ARMS,ARM_FACTS_SYSTEM,ARM_FACTS_TOKENS,ARM_PREDICT_SYSTEM,ARM_REVIEW_FACTS_SYSTEM,MAX_ARM_FILMS,MIN_RELEVANT,TARGETED_LIMIT,cleanAspects,generalQuery,hasReviewObservations,missingAspects,observedBy,rankCandidates,readKinopoiskReviews,readPublications,relevantRows,reviewPage,targetedQuery,withoutPublicOpinion,withoutPublicSections} from './prediction-executor-research.js';

export const EXECUTOR_PROMPT_VERSION='px-5';
// Stronger models a named shadow run may compare on the prediction call (USD per million tokens). Never used by `on`.
export const COMPARE_MODELS={
 '@cf/deepseek-ai/deepseek-v4.1-flash-1214':{input:0.3,output:1.2,effort:'none',maxTokens:1800},
 // GLM cannot switch reasoning off, and reasoning is spent from the completion budget
 '@cf/zai-org/glm-5.3':{input:1.4,output:4.4,effort:'low',maxTokens:8000}};
const COMPARE_TIMEOUT_MS=180000;
const priceOf=(model,usage)=>{
 const price=COMPARE_MODELS[model];
 if(!price)return costOf(model,usage);
 const input=Number(usage?.prompt_tokens??NaN),output=Number(usage?.completion_tokens??NaN);
 return Number.isFinite(input)&&Number.isFinite(output)?{known:true,usd:(input*price.input+output*price.output)/1e6}:{known:false,usd:null};
};
export const FIRST_RUN_LIMIT_USD=50,FIRST_RUN_MONTHS=2,MONTH_LIMIT_USD=20;
// A collection page is one Workflow step: three calls a Film (pause excluded) stay far below the per-invocation limits.
export const DEFAULT_SIZE=5,PORTION_SIZE=20,MAX_SIZE=20,COLLECTION_PAGE=100,PAUSE_EVERY=20;
// The facts answer carries a quote for every claim.
export const FACTS_TOKENS=4000;
// Films computed at once. Their D1 writes and heartbeats still go one at a time, and their results go to the submit as one batch.
export const CONCURRENCY=3,SUBMIT_MAX_BYTES=50000;
const serialQueue=()=>{let tail=Promise.resolve();return work=>{const out=tail.then(work);tail=out.catch(()=>{});return out;};};
// one submit body stays under the route's size limit
function bodyChunks(rows){
 const out=[];let size=0;
 for(const row of rows){
  const bytes=new TextEncoder().encode(JSON.stringify(row.item)).length;
  if(!out.length||size+bytes>SUBMIT_MAX_BYTES){out.push([]);size=0;}
  out.at(-1).push(row);size+=bytes;
 }
 return out;
}
// The two-minute recovery tick revives the executor, one instance per bucket while nothing is wrong. No stored state: the lease and the latest run records say the rest.
export const KICK_BUCKET_MS=10*60000;
// After an abnormal stop it waits as the other background processes do (the 1, 5, 15, 60 minute tiers of ADR 0098), by how many runs in a row ended that way; the first interrupted portion is revived at the next tick.
export const RETRY_MINUTES=Object.freeze([1,5,15,60]);
// a run left open (`crashed`, `lease_expired`) or interrupted by storage
// `lease_lost_recovered`: what the next start writes on a run that died with the lease
export const INTERRUPTED_STOPS=new Set(['runner_aborted','storage_error','crashed','lease_expired','lease_lost_recovered']);
// retrying a provider outage at once would pay for the same calls, so it starts a tier higher; an exhausted quota would surely fail again
export const OUTAGE_STOPS=new Set(['api_error','model_unavailable','quota']);
export function retryDelayMs(stop,streak=1){
 if(stop==='quota')return 60*60000;
 const tier=(INTERRUPTED_STOPS.has(stop)?0:1)+Math.max(1,streak)-1;
 return RETRY_MINUTES[Math.min(tier,RETRY_MINUTES.length-1)]*60000;
}
// Waits between the attempts of one database step that the platform refused for load. Paid provider calls are never repeated by this.
export const TRANSIENT_DELAYS_MS=[2000,10000,30000];
const transient=error=>['queued_too_long','window_limit','reset'].includes(d1ErrorClass(error))||/overloaded/i.test(String(error?.message)+' '+String(error?.cause?.message));
// the batch API answers a refused read as `blocked` and retryable, and a contended lease as `busy`
const unanswered=answer=>answer==='unreadable'||answer?.status==='busy'||answer?.status==='blocked'&&answer.retryable===true;
const patience=sleep=>async work=>{
 for(let attempt=0;;attempt++){
  try{const out=await work();if(!unanswered(out)||attempt>=TRANSIENT_DELAYS_MS.length)return out;}
  catch(error){if(attempt>=TRANSIENT_DELAYS_MS.length||!transient(error))throw error;}
  await sleep(TRANSIENT_DELAYS_MS[attempt]);
 }
};
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const direct=work=>work();
// A shadow run may skip the first Films of the queue, so that different Films can be sampled; with the portion size this stays within the manifest ceiling.
export const MAX_SHADOW_OFFSET=80;
// a manual shadow run may name its Films instead (`film:<n>` or `film--<n>`)
const namedFilms=ids=>Array.isArray(ids)&&ids.length>=1&&ids.length<=MAX_SIZE&&ids.every(id=>/^film(:|--)[A-Za-z0-9._-]+$/.test(String(id)))?[...new Set(ids.map(id=>String(id).replaceAll('--',':')))]:null;
// This many unexpected Film failures in a row are a fault of the executor or its storage, not of the Films.
const MAX_UNEXPECTED=3,COMPLETE_ATTEMPTS=3;
const STORAGE_FAULT=/D1_|\bD1\b|overloaded|network|connection|timed? ?out|subrequest|too many requests|storage/i;
// Charged when the provider reports no usage, so an unmeasured call still counts against the limit.
const HEADROOM_USD=0.01,MODEL_TIMEOUT_MS=90000;

// An unread pause holds like a pause (src/background-pause.js), and is reported as what it is.
const heldReason=held=>held==='unreadable'?'pause_unreadable':'background_paused';
const PAUSE_STOPS=new Set(['background_paused','pause_unreadable']);
// AIR-1282: a temporary first-pass bound, so `on` (and a shadow selection) takes current Watchlist members only. Absent, empty or `all`: the whole queue.
// Any other value bounds, so a mistyped variable never spends on the whole catalog.
export const executorScope=env=>[undefined,null,'','all'].includes(env?.PREDICTION_EXECUTOR_SCOPE)?null:'watchlist';
export const executorMode=env=>env?.PREDICTION_EXECUTOR==='on'||env?.PREDICTION_EXECUTOR==='shadow'?env.PREDICTION_EXECUTOR:'off';
// The budget of the first full-catalog run covers the first two calendar months of the ledger (December 2026 and January 2027).
const monthIndex=month=>Number(month.slice(0,4))*12+Number(month.slice(5,7));
const limitOf=spend=>spend.firstMonth===null||monthIndex(spend.month)-monthIndex(spend.firstMonth)<FIRST_RUN_MONTHS?FIRST_RUN_LIMIT_USD:MONTH_LIMIT_USD;
export async function spendState(env,now){
 const spend=await readSpend(env,now);
 if(!spend)return {allowed:false,reason:'schema_missing'};
 const limit=limitOf(spend);
 return {allowed:spend.usd+HEADROOM_USD<=limit,reason:'spend_limit',usd:spend.usd,limit};
}
// The amount is recorded BEFORE the paid call, so a crash, an unreadable answer or a parallel run cannot overshoot the limit.
async function reserve(env,now,service,usd,patient,serial){return serial(async()=>{
 const at=now();
 // a repeated record can only over-count, which is the safe side of a limit
 await patient(()=>recordSpend(env,{service,usd,now:at}));
 const spend=await patient(()=>readSpend(env,at));
 if(!spend||spend.usd>limitOf(spend)){await adjustSpend(env,{service,usd:-usd,now:at});throw new SourceStop('quota');}
 return at;
});}

// One model call, asked at most twice for a readable JSON object. `alive` refuses before any paid attempt of a run that must stop.
async function ask(env,now,alive,messages,usable,maxTokens,patient,serial,model=EXECUTOR_MODEL,observe=null){
 const extra=COMPARE_MODELS[model];
 for(const temperature of extra?[0]:[0,0.3]){
  await alive();
  // the upper estimate: two characters a token and the whole completion budget
  const estimate=priceOf(model,{prompt_tokens:Math.ceil(JSON.stringify(messages).length/2),completion_tokens:maxTokens}).usd;
  const at=await reserve(env,now,'model',estimate,patient,serial);
  let output;
  try{output=await within(env.AI.run(model,{messages,max_completion_tokens:maxTokens,temperature,...(extra?{reasoning_effort:extra.effort}:{chat_template_kwargs:{enable_thinking:false}})}),extra?COMPARE_TIMEOUT_MS:MODEL_TIMEOUT_MS);}
  catch(error){throw new SourceStop(/quota|neuron|limit|429|3036|4006/i.test(String(error?.message))?'quota':'model_unavailable');}
  const cost=priceOf(model,output?.usage??output?.result?.usage);
  // not repeated and never fatal: the answer is already paid, and the estimate stays as the charge
  if(cost.known)await serial(()=>adjustSpend(env,{service:'model',usd:cost.usd-estimate,now:at})).catch(()=>{});
  observe?.(output);
  const answer=parseAnswer(readReply(output).raw);
  if(answer&&usable(answer))return answer;
 }
 return null;
}

// One Film of a started run: research, facts, prediction, shaped as one item of the submit contract.
export async function computeFilm(env,{film,profile,filmId,write,now,fetchImpl=fetch,alive=async()=>{},patient=direct,serial=direct,compare=[],draft=null}){
 // `search` rises when stored research must be read again: 2 = all research before it saw no web text (AIR-1233)
 const raw=film.modelMetadata||{},tmdbId=tmdbIdOf(raw),failure={filmId:film.filmId,prediction:{}};
 // public scores, votes, popularity and verdicts leave every external text before a model sees it; the synopsis is the only free text of the metadata
 const metadata={...raw,...(raw.synopsis?{synopsis:withoutPublicOpinion(raw.synopsis)}:{})};
 const inputDigest=sha256Hex(canonicalJson({prompt:EXECUTOR_PROMPT_VERSION,search:2,title:raw.title??null,original:raw.original??null,year:raw.year??null,synopsis:raw.synopsis??null,directors:raw.directors??null,actors:raw.actors??null}));
 const tmdb=await readTmdbMovie(env,tmdbId,fetchImpl);
 if(write&&tmdb.known)await serial(()=>patient(()=>writeFilmCollection(env,{filmId,tmdbId,collectionId:tmdb.collectionId,now:now()})));
 let research=await patient(()=>readResearch(env,filmId));
 if(!research||research.inputDigest!==inputDigest||research.model!==EXECUTOR_MODEL){
  const page=tmdb.known?await readWikipedia(tmdb,fetchImpl):{ref:null,text:''},text=withoutPublicOpinion(withoutPublicSections(page.text)),wiki={...page,text,ref:text?page.ref:null};
  await alive();
  await reserve(env,now,'search',SEARCH_USD,patient,serial);
  // every result is looked at before the size budget, so a page about another Film takes no room of a page about this one
  const found=(await searchWeb(env.AI,metadata,null,{maxChars:5*2000})).map(row=>({url:row.url,name:row.title,title:withoutPublicOpinion(row.title),text:withoutPublicOpinion(row.text)})).filter(row=>row.text);
  const web=relevantRows([],found,raw,tmdb.titles,WEB_MAX_CHARS),reviews=new Set(web.flatMap((row,index)=>reviewPage(row,raw,tmdb.titles)?[index+1]:[]));
  console.log(JSON.stringify({event:'prediction_search_filtered',filmId,found:found.length,kept:web.length,reviews:reviews.size}));
  const excerpts=web.map((row,index)=>'['+(index+1)+'] ('+(reviews.has(index+1)?'рецензия':'не рецензия')+') '+row.title+': '+row.text).join('\n');
  const material={role:'user',content:'ФИЛЬМ:\n'+JSON.stringify(metadata)+'\nВИКИПЕДИЯ:\n'+(wiki.text||'(нет)')+'\nВЫДЕРЖКИ:\n'+(excerpts||'(нет)')};
  const facts=await ask(env,now,alive,[{role:'system',content:FACTS_SYSTEM},material],usableFacts,FACTS_TOKENS,patient,serial);
  if(!facts)return {item:failure,failed:'facts_unreadable'};
  const read={wiki:wiki.ref,wikiChars:wiki.text.length,...(wiki.partial?{wikiPartial:true}:{}),web:web.map(row=>row.url),webChars:web.reduce((total,row)=>total+row.text.length,0)};
  // the stored row holds the URL list; which of them is the article, the excerpts in their numbered order, and how much text was read travel with the facts
  const proven=verifyFacts(facts,{texts:{wiki:wiki.text,meta:metadata.synopsis,...Object.fromEntries(web.map((row,index)=>[index+1,row.text]))},reviews});
  research={facts:{...withoutPublicOpinion(cleanFacts(proven)),read},sources:[...new Set([wiki.ref,...read.web].filter(Boolean))]};
  if(write)await serial(()=>patient(()=>writeResearch(env,{filmId,inputDigest,model:EXECUTOR_MODEL,...research,now:now()})));
 }
 // stored research goes through the same shaping as a fresh answer, so a stored placeholder never reaches the next call
 const {read,...stored}=research.facts,facts=cleanFacts(stored),sources=read,reuse=film.plan==='prediction_only',built=buildFingerprint(facts,sources,metadata),fingerprint=reuse?film.fingerprint:built;
 // a reused fingerprint keeps its own confidence: this run's research did not produce it
 const confidence=['low','medium','high'].includes(fingerprint?.confidence)?fingerprint.confidence:'low';
 const examples=await patient(async()=>readExamples(env,filmId,await readSeriesFilmIds(env,filmId)));
 const names=[metadata.title,metadata.original,...(tmdb.titles??[])];
 // the target leaves every profile text, the published one and a draft alike
 const forTarget=source=>scrubTarget({...source,anchorFilms:withoutTarget(source?.anchorFilms,metadata,filmId)},names);
 const body=forTarget(profile.body);
 // AIR-1285: what the facts call noted about the making of the Film, scrubbed again (stored research may predate a pattern); an empty list is left out
 const observations=Object.fromEntries(Object.entries(withoutPublicOpinion({strengths:facts.strengths,risks:facts.risks})).filter(([,items])=>items.length));
 const plot={...predictionFacts(facts,built,sources),...observations,...(tmdb.blackAndWhite?{color:'чёрно-белый'}:{})};
 const messagesFor=profileBody=>[{role:'system',content:PREDICT_SYSTEM},{role:'user',content:'ПРОФИЛЬ ВКУСА:\n'+JSON.stringify(profileBody)+'\nОЦЕНКИ ДРУГИХ ЧАСТЕЙ СЕРИИ:\n'+JSON.stringify(examples.series)+'\nОЦЕНКИ ФИЛЬМОВ ТЕХ ЖЕ ЖАНРОВ (слабое сходство):\n'+JSON.stringify(examples.similar)+'\nФИЛЬМ:\n'+JSON.stringify(metadata)+'\nФАКТЫ:\n'+JSON.stringify(plot)}],usable=candidate=>Number.isFinite(Number(candidate.predictedRating));
 const messages=messagesFor(body);
 const answer=await ask(env,now,alive,messages,usable,1800,patient,serial);
 // A shadow run may also put every model to a draft profile, on the same facts: `<model>#draft`.
 const arms=[...compare.map(model=>[model,model,messages]),...(draft?[EXECUTOR_MODEL,...compare].map(model=>[model+'#draft',model,messagesFor(forTarget(draft))]):[])];
 const compared={};
 for(const [name,model,prompt] of arms){
  const price=COMPARE_MODELS[model];
  try{
   const other=await ask(env,now,alive,prompt,usable,price?price.maxTokens:1800,patient,serial,...(price?[model]:[]));
   const shaped=other&&buildPrediction(other,{facts,sources,confidence,model,metadata});
   compared[name]=shaped?{rating:shaped.prediction.predictedRating,p4:shaped.prediction.probability4Plus}:{failed:'prediction_unreadable'};
  }catch(error){
   if(error?.reason!=='model_unavailable'&&error?.reason!=='quota')throw error;
   compared[name]={failed:error.reason};
  }
 }
 const predicted=buildPrediction(answer,{facts,sources,confidence,model:EXECUTOR_MODEL,metadata});
 if(!predicted)return {item:failure,failed:'prediction_unreadable'};
 return {item:{filmId:film.filmId,...(reuse?{}:{fingerprint}),...predicted},webChars:read?.webChars??null,...(arms.length?{compared}:{}),color:tmdb.blackAndWhite?'чёрно-белый':null};
}

// AIR-1282 (E3a): the research arms of a named shadow run on one Film. The article and every search are read once and shared by the arms, so
// arms are comparable only within one instance. Nothing is stored but the spend; publication texts live in this call alone.
export async function computeArms(env,{film,profile,filmId,arms,now,fetchImpl=fetch,alive=async()=>{},patient=direct,serial=direct}){
 const raw=film.modelMetadata||{},tmdb=await readTmdbMovie(env,tmdbIdOf(raw),fetchImpl);
 // the synopsis is the only free text of the metadata
 const metadata={...raw,...(raw.synopsis?{synopsis:withoutPublicOpinion(raw.synopsis)}:{})};
 const page=tmdb.known?await readWikipedia(tmdb,fetchImpl):{ref:null,text:''},wiki={...page,text:withoutPublicOpinion(withoutPublicSections(page.text))};
 const searched=new Map();
 const search=async(query,options)=>{
  if(!searched.has(query)){
   await alive();
   await reserve(env,now,'search',SEARCH_USD,patient,serial);
   searched.set(query,(await searchWeb(env.AI,raw,query,options)).map(row=>({url:row.url,name:row.title,title:withoutPublicOpinion(row.title),text:withoutPublicOpinion(row.text),query})).filter(row=>row.text));
  }
  return searched.get(query);
 };
 const addRelevant=(chosen,found)=>relevantRows(chosen,found,raw,tmdb.titles,WEB_MAX_CHARS);
 const examples=await patient(async()=>readExamples(env,filmId,await readSeriesFilmIds(env,filmId)));
 const names=[raw.title,raw.original,...(tmdb.titles??[])];
 const body=scrubTarget({...profile.body,anchorFilms:withoutTarget(profile.body?.anchorFilms,raw,filmId)},names);
 // What every arm sends alike is returned once a Film (the Workflow output is limited): a final user message is its prefix followed by the arm's own part.
 const inputPrefix={extraction:'ФИЛЬМ:\n'+JSON.stringify(metadata)+'\nВИКИПЕДИЯ:\n'+(wiki.text||'(нет)')+'\nМАТЕРИАЛЫ:\n',
  prediction:'ПРОФИЛЬ ВКУСА:\n'+JSON.stringify(body)+'\nОЦЕНКИ ДРУГИХ ЧАСТЕЙ СЕРИИ:\n'+JSON.stringify(examples.series)+'\nОЦЕНКИ ФИЛЬМОВ ТЕХ ЖЕ ЖАНРОВ (слабое сходство):\n'+JSON.stringify(examples.similar)+'\nФИЛЬМ:\n'+JSON.stringify(metadata)+'\nФАКТЫ:\n'};
 // a page or review text is returned only as its length and digest
 const unstored=text=>'[текст не сохраняется: '+text.length+' знаков, sha256 '+sha256Hex(text)+']';
 // one extraction over numbered materials: every search excerpt, then the text of each read publication (arm D) or viewer review (arm E) under its own number
 const extract=async(rows,pages=[],reviews=[])=>{
  const proof=new Set([...rows.flatMap((row,index)=>reviewPage(row,raw,tmdb.titles)?[index+1]:[]),...[...pages,...reviews].map((one,index)=>rows.length+index+1)]);
  const materialOf=record=>[...rows.map((row,index)=>'['+(index+1)+'] ('+(proof.has(index+1)?'рецензия':'не рецензия')+') '+row.title+' (выдержка поиска): '+row.text),
   ...pages.map((one,index)=>{const excerpt=rows.findIndex(row=>row.url===one.candidate);
    return '['+(rows.length+index+1)+'] (рецензия) '+rows[excerpt].title+' (публикация из выдержки ['+(excerpt+1)+'], '+(one.access==='full'?'прочитана':'прочитана частично')+'): '+(record?unstored(one.text):one.text);}),
   ...reviews.map((one,index)=>'['+(rows.length+index+1)+'] (рецензия) (отзыв зрителя'+(one.access==='full'?'':', прочитан частично')+'): '+(record?unstored(one.text):one.text))].join('\n');
  const answer=await ask(env,now,alive,[{role:'system',content:reviews.length?ARM_REVIEW_FACTS_SYSTEM:ARM_FACTS_SYSTEM},{role:'user',content:inputPrefix.extraction+(materialOf(false)||'(нет)')}],usableFacts,ARM_FACTS_TOKENS,patient,serial);
  const count=rows.length+pages.length+reviews.length;
  const sources={wiki:wiki.text?wiki.ref:null,wikiChars:wiki.text.length,...(wiki.partial?{wikiPartial:true}:{}),web:[...rows.map(row=>row.url),...pages.map(one=>one.candidate),...reviews.map(one=>one.url)],webChars:[...rows,...pages,...reviews].reduce((total,one)=>total+one.text.length,0)};
  const listed=[...(sources.wiki?[{n:'wiki',url:sources.wiki,kind:'wikipedia',access:wiki.partial?'partial':'full',chars:wiki.text.length}]:[]),
   ...rows.map((row,index)=>({n:index+1,url:row.url,kind:'search',access:'snippet',chars:row.text.length,query:row.query})),
   ...pages.map((one,index)=>({n:rows.length+index+1,url:one.candidate,kind:'publication',access:one.access,chars:one.text.length})),
   ...reviews.map((one,index)=>({n:rows.length+index+1,url:one.url,kind:'viewer_review',access:one.access,chars:one.text.length}))];
  const input=materialOf(true)||'(нет)';
  if(!answer)return {failed:'facts_unreadable',sources:listed,input:{extraction:input}};
  const texts={wiki:wiki.text,meta:metadata.synopsis,...Object.fromEntries([...rows,...pages,...reviews].map((one,index)=>[index+1,one.text]))};
  const limit=count+1,checked=verifyFacts(answer,{texts,reviews:proof}),facts=withoutPublicOpinion(cleanFacts(checked,limit)),aspects=cleanAspects(checked.aspects,!!sources.wiki,count,rows.length,reviews.length?'viewer_review':'publication');
  return {facts,aspects,reviewed:hasReviewObservations(aspects,rows,raw,tmdb.titles),observedBy:observedBy(aspects),missing:missingAspects(aspects),read:sources,sources:listed,limit,input:{extraction:input}};
 };
 const predict=async found=>{
  if(found.failed)return found;
  const {facts,aspects,read,limit,reviewed,...rest}=found,fingerprint=buildFingerprint(facts,read,metadata,limit);
  // no review was seen: the code, whatever the model says, marks the prediction as low confidence
  if(!reviewed)fingerprint.confidence='low';
  const observations=Object.fromEntries(Object.entries({strengths:facts.strengths,risks:facts.risks}).filter(([,items])=>items.length));
  // an observation whose source was not read is the model's memory and stays out
  const plot={...predictionFacts(facts,fingerprint,read),...observations,aspects:Object.fromEntries(Object.entries(aspects).filter(([,one])=>one.status==='observed').map(([key,one])=>[key,one.text])),...(reviewed?{}:{reviewObservations:'нет'}),...(tmdb.blackAndWhite?{color:'чёрно-белый'}:{})};
  const part=JSON.stringify(plot);
  const answer=await ask(env,now,alive,[{role:'system',content:ARM_PREDICT_SYSTEM},{role:'user',content:inputPrefix.prediction+part}],candidate=>Number.isFinite(Number(candidate.predictedRating)),1800,patient,serial);
  const input={...rest.input,prediction:part};
  const predicted=buildPrediction(answer,{facts,sources:read,confidence:fingerprint.confidence,model:EXECUTOR_MODEL,metadata});
  if(!predicted)return {...rest,failed:'prediction_unreadable',facts,aspects,fingerprint,input};
  // the access each source really had, in the words of the assessment contract
  const access=new Map(rest.sources.map(one=>[one.url,{full:'full_text',partial:'partial_text',snippet:'search_snippet'}[one.access]]));
  for(const source of predicted.assessment.sources)if(source.kind==='web_research')source.access=access.get(source.ref)??source.access;
  return {...rest,rating:predicted.prediction.predictedRating,p4:predicted.prediction.probability4Plus,...predicted,facts,aspects,fingerprint,input};
 };
 const wanted=ARMS.filter(arm=>arms.includes(arm)),out={},same=other=>({sameAs:other,rating:out[other].rating,p4:out[other].p4});
 if(wanted.includes('A'))out.A=await predict(await extract(await search(generalQuery(raw))));
 // the retrieval of arm B, read once for arms B-E
 let searchedBase=null;
 const reviewSearch=async()=>{
  if(searchedBase)return searchedBase;
  let first=addRelevant([],await search(targetedQuery(raw),{limit:TARGETED_LIMIT,maxChars:TARGETED_LIMIT*2000}));
  // the general query is arm A's: one call serves both
  const fallback=first.filter(row=>reviewPage(row,raw,tmdb.titles)).length<MIN_RELEVANT;
  if(fallback)first=addRelevant(first,await search(generalQuery(raw)));
  const b=await extract(first);
  return searchedBase={first,fallback,b};
 };
 if(wanted.some(arm=>'BCD'.includes(arm))){
  const {first,fallback,b}=await reviewSearch();
  if(wanted.includes('B'))out.B=await predict(b);
  if(wanted.includes('C')||wanted.includes('D')){
   // the general query is added only when an applicable aspect has no confirmed observation and it was not asked for B already
   const rows=!b.failed&&b.missing.length&&!fallback?addRelevant(first,await search(generalQuery(raw))):first;
   const gap=rows.length>first.length,c=gap?await extract(rows):b;
   if(wanted.includes('C'))out.C=!gap&&out.B?same('B'):await predict(c);
   if(wanted.includes('D')){
    const pages=await readPublications(rankCandidates(rows.map(row=>row.url),tmdb),fetchImpl);
    const unchanged=out.C&&!pages.length;
    out.D=unchanged?same(out.C.sameAs??'C'):await predict(pages.length?await extract(rows,pages):c);
   }
  }
 }
 // Arm E: the Kinopoisk request limit is spared, so it is asked only when the search left no review observation. Whatever happens there, the arm
 // goes on with what the search found.
 if(wanted.includes('E')){
  const {first,b}=await reviewSearch();
  let found=b,kinopoisk;
  if(b.failed||b.reviewed)kinopoisk={fired:false,reason:b.failed?'facts_unreadable':'search_has_review_evidence'};
  else{
   await alive();
   const read=await readKinopoiskReviews(env,tmdb,fetchImpl);
   kinopoisk={fired:true,reason:'no_review_evidence',outcome:read.failed??(read.reviews.length?'used':'no_reviews'),...(read.status===undefined?{}:{status:read.status}),...(read.id?{id:read.id,reviews:read.reviews.length}:{})};
   if(read.reviews?.length){
    const again=await extract(first,[],read.reviews);
    if(again.failed)kinopoisk.outcome='facts_unreadable';else found=again;
   }
  }
  out.E={...(found===b&&out.B?same('B'):await predict(found)),kinopoisk};
 }
 return {filmId:film.filmId,title:raw.title??null,color:tmdb.blackAndWhite?'чёрно-белый':null,queries:[...searched.keys()],systems:{extraction:ARM_FACTS_SYSTEM,prediction:ARM_PREDICT_SYSTEM,...(wanted.includes('E')?{reviewExtraction:ARM_REVIEW_FACTS_SYSTEM}:{})},inputPrefix,arms:out};
}

// AIR-1282 (E3b): a shadow run may replay saved prediction prompts on another model. It calls only the model: no search, no selection,
// and no D1 write but the spend. The prompts carry the profile, so they are never logged and never returned.
export const REPLAY_MODELS=Object.freeze({gemma:EXECUTOR_MODEL,'deepseek-v4.1-flash-1214':'@cf/deepseek-ai/deepseek-v4.1-flash-1214'});
// The instance event is also limited to 1 MiB, which long prompts reach before this count.
export const MAX_REPLAY_ITEMS=20;
// `format:'json'` (AIR-1282, E2) returns whatever JSON object the model answers, with its text. Its completion budget may be raised to that
// of the arm extraction. The text and the object of one item take at most this much each as JSON, so the output of MAX_REPLAY_ITEMS stays
// below the 1 MiB of a Workflow value.
export const MAX_REPLAY_TOKENS=ARM_FACTS_TOKENS,REPLAY_FIELD_MAX_BYTES=20000;
const jsonBytes=value=>new TextEncoder().encode(JSON.stringify(value)).length;
// The text as the model gave it, also from a reply `readReply` refuses (a cut-off answer), clipped to the field size.
function replyText(output){
 const {raw,failure}=readReply(output);
 const content=raw??(output?.choices??output?.result?.choices)?.[0]?.message?.content??'';
 let text=typeof content==='string'?content:JSON.stringify(content),size=jsonBytes(text);
 const clipped=size>REPLAY_FIELD_MAX_BYTES;
 for(;size>REPLAY_FIELD_MAX_BYTES;size=jsonBytes(text))text=text.slice(0,Math.floor(text.length*Math.min(0.95,REPLAY_FIELD_MAX_BYTES/size)));
 return {raw:text,...(clipped?{rawClipped:true}:{}),...(failure?{finish:failure}:{})};
}
const replayItems=items=>Array.isArray(items)&&items.length>=1&&items.length<=MAX_REPLAY_ITEMS
 &&items.every(item=>/^[A-Za-z0-9._:#-]{1,100}$/.test(typeof item?.key==='string'?item.key:'')&&[item.system,item.user].every(text=>typeof text==='string'&&text))
 &&new Set(items.map(item=>item.key)).size===items.length;

async function replayRun(env,payload,step,{now,patient}){
 const mode=executorMode(env);
 if(mode==='off')return {status:'off'};
 const refuse=reason=>({status:'blocked',mode,reason,results:[]});
 if(mode!=='shadow')return refuse('replay_is_shadow_only');
 const {replay:items,model:name,format,maxTokens,...rest}=payload,json=format==='json';
 const budgetOk=maxTokens===undefined||json&&Number.isInteger(maxTokens)&&maxTokens>=1&&maxTokens<=MAX_REPLAY_TOKENS;
 if(Object.keys(rest).length||format!==undefined&&!json||!budgetOk||!Object.hasOwn(REPLAY_MODELS,name)||!replayItems(items))return refuse('invalid_replay_run');
 const held=await step.do('pause',STEP,()=>patient(()=>backgroundHeld(env,'predictions')));
 if(held)return {status:'paused',reason:heldReason(held)};
 const money=await step.do('spend',STEP,()=>patient(()=>spendState(env,now())));
 if(!money.allowed)return {status:'paused',reason:money.reason};
 const model=REPLAY_MODELS[name],serial=serialQueue(),results=[];let stop=null;
 const alive=async()=>{
  const paused=await patient(()=>backgroundHeld(env,'predictions'));
  if(paused)throw new SourceStop(heldReason(paused));
  if(!(await patient(()=>spendState(env,now()))).allowed)throw new SourceStop('quota');
 };
 // one step an item, never repeated: a paid call is not paid twice
 const compute=(item,index)=>step.do('replay-'+index,COMPARE_STEP,async()=>{
  const {key}=item;
  // of the last paid answer
  let reply={};
  try{
   const messages=[{role:'system',content:item.system},{role:'user',content:item.user}];
   const usable=json?()=>true:candidate=>Number.isFinite(Number(candidate.predictedRating));
   const answer=await ask(env,now,alive,messages,usable,maxTokens??COMPARE_MODELS[model]?.maxTokens??1800,patient,serial,model,json?output=>{reply=replyText(output);}:null);
   if(json){
    if(!answer)return {key,failed:'answer_unreadable',...reply};
    return jsonBytes(answer)>REPLAY_FIELD_MAX_BYTES?{key,failed:'answer_too_large',...reply}:{key,answer,...reply};
   }
   // the same shaping as a computed prediction; its confidence is derived from research, which a replay does not have
   const confidence=['low','medium','high'].includes(answer?.confidence)?answer.confidence:null;
   const shaped=buildPrediction(answer,{facts:{},sources:{web:[]},confidence,model,metadata:{}});
   if(!shaped)return {key,failed:'prediction_unreadable'};
   const {predictedRating,probability4Plus}=shaped.prediction;
   return {key,predictedRating,probability4Plus,confidence};
  }catch(error){
   if(error?.name==='SourceStop')return {key,failed:error.reason,...reply,...(error.reason==='model_unavailable'?{}:{stop:error.reason})};
   console.warn(JSON.stringify({event:'prediction_executor_replay_failed',index,name:String(error?.name||'Error')}));
   return {key,failed:'unexpected',...(STORAGE_FAULT.test(String(error?.message)+' '+String(error?.cause?.message))?{stop:'runner_aborted'}:{})};
  }
 });
 for(let first=0;first<items.length&&!stop;first+=CONCURRENCY){
  const group=items.slice(first,first+CONCURRENCY);
  const settled=await Promise.allSettled(group.map((item,at)=>compute(item,first+at)));
  settled.forEach((one,at)=>{
   const {stop:reason,...out}=one.status==='fulfilled'?one.value:{key:group[at].key,failed:'unexpected',stop:'runner_aborted'};
   stop??=reason??null;results.push(out);
  });
 }
 // every item is answered: the ones a stop left uncalled carry its reason
 results.push(...items.slice(results.length).map(item=>({key:item.key,failed:stop})));
 return {status:stop?'stopped':'done',mode,...(stop?{reason:stop}:{}),model,results};
}

const STEP={retries:{limit:1,delay:'30 seconds'},timeout:'10 minutes'};
// A Film step is never repeated: its paid calls are not paid twice.
const FILM_STEP={retries:{limit:0,delay:'30 seconds'},timeout:'10 minutes'};
const COMPARE_STEP={...FILM_STEP,timeout:'30 minutes'};
const plain=id=>String(id).replaceAll('--',':');

// `ports` (src/enrichment.js `predictionExecutorPorts`): `post(path,body)` is the batch API, `shadowPlan(size,offset,only)` the read-only selection with its model view, `validate(item,film)` the submit's pure validators.
export async function ensurePredictionExecutor(env,ports,{now=Date.now()}={}){
 if(executorMode(env)!=='on'||!env.PREDICTION_EXECUTOR_WORKFLOW)return {status:'off'};
 const money=await spendState(env,new Date(now).toISOString());
 if(!money.allowed)return {status:'paused',reason:money.reason};
 const last=await ports.activity(now);
 if(last.busy)return {status:'busy'};
 if(INTERRUPTED_STOPS.has(last.stop)||OUTAGE_STOPS.has(last.stop)){
  // one minute is under the tick itself: the first interrupted portion is not held at all
  const delay=retryDelayMs(last.stop,last.streak);
  if(delay>RETRY_MINUTES[0]*60000&&now-Date.parse(last.endedAt||'')<delay)return {status:'backoff',reason:last.stop};
  // not the bucket id, which the dead instance may already hold: one revival per dead run
  if(last.runId){const revived=await startInstance(env,'px-after-'+last.runId);if(revived.status==='started')return revived;}
 }
 return startInstance(env,'px-'+Math.floor(now/KICK_BUCKET_MS));
}
// The platform refuses a second instance of one id: that is the single start per bucket or per predecessor.
// AIR-1294: an instance issues its D1 calls one after another, so it asks for a place next to the D1 primary (WEUR), as the catalog drain does (AIR-816). The hint is best effort and holds for the instance's life.
async function startInstance(env,id){
 try{await env.PREDICTION_EXECUTOR_WORKFLOW.create({id,params:{continuous:true},locationHint:'weur'});return {status:'started',id};}
 catch(error){console.log(JSON.stringify({event:'prediction_executor_not_started',id,name:String(error?.name||'Error')}));return {status:'not_started',id};}
}

export async function runPredictionExecutor(env,payload,step,ports,{fetchImpl=fetch,now=()=>new Date().toISOString(),sleep=wait}={}){
 const patient=patience(sleep);
 if(payload?.replay!==undefined)return replayRun(env,payload,step,{now,patient});
 if(payload?.task==='collections')return backfillCollections(env,payload,step,{fetchImpl,now});
 const mode=executorMode(env);
 if(mode==='off')return {status:'off'};
 const write=mode==='on';
 const held=await step.do('pause',STEP,()=>patient(()=>backgroundHeld(env,'predictions')));
 if(held)return {status:'paused',reason:heldReason(held)};
 const money=await step.do('spend',STEP,()=>patient(()=>spendState(env,now())));
 if(!money.allowed)return {status:'paused',reason:money.reason};
 const size=Number.isInteger(payload?.size)&&payload.size>=1&&payload.size<=MAX_SIZE?payload.size:payload?.continuous?PORTION_SIZE:DEFAULT_SIZE;
 // one key per instance, so a later instance never rejoins an earlier, finished run
 const own=payload?.key?String(payload.key):await step.do('key',STEP,async()=>crypto.randomUUID());
 const key=('executor-'+own.replace(/[^A-Za-z0-9._:-]/g,'-')).slice(0,100).padEnd(16,'0');
 // shadow only: `on` never reads `filmIds`
 const picked=!write&&!payload?.continuous&&payload?.filmIds!==undefined;
 if(picked&&!namedFilms(payload.filmIds))return {status:'blocked',mode,reason:'invalid_film_ids',results:[]};
 // AIR-1282: research arms, only in a named shadow run of at most three Films, alone
 const arms=picked&&payload.arms!==undefined?[payload.arms].flat():null;
 if(arms&&(!arms.length||!arms.every(arm=>ARMS.includes(arm))||namedFilms(payload.filmIds).length>MAX_ARM_FILMS||payload.compareModels!==undefined||payload.draftProfile!==undefined))return {status:'blocked',mode,reason:'invalid_arm_run',results:[]};
 // a repeated start joins its own run by the invocation key
 const only=executorScope(env);
 const plan=await step.do('start',STEP,()=>write?patient(()=>ports.post('/api/enrichment/batch/start',{scope:'watchlist_all',mode:'queued',trigger:'scheduled',manifestSize:size,invocationKey:key,...(only?{only}:{})})):picked?ports.shadowFilms(namedFilms(payload.filmIds)):ports.shadowPlan(size,Number.isInteger(payload?.offset)&&payload.offset>=0&&payload.offset<=MAX_SHADOW_OFFSET?payload.offset:0,only));
 const run=write&&plan.status==='running'?{runId:plan.runId,epoch:plan.lease.epoch}:null;
 // Retried, so one failed answer does not leave the lease held until its TTL.
 const complete=async reason=>{
  for(let attempt=0;attempt<COMPLETE_ATTEMPTS;attempt++){
   const out=await step.do('complete-'+attempt,STEP,async()=>{
    try{const answer=await ports.post('/api/enrichment/complete',{runId:run.runId,...(reason?{reason}:{})});return {status:answer.status??answer.code??'unknown',done:!!answer.counts||answer.status==='lease_lost',...(answer.counts?{counts:answer.counts}:{})};}
    catch{return {status:'complete_failed',done:false};}
   });
   if(out.done)return out;
   if(step.sleep&&attempt+1<COMPLETE_ATTEMPTS)await step.sleep('complete-wait-'+attempt,'30 seconds');
  }
  console.warn(JSON.stringify({event:'prediction_executor_complete_failed',runId:run.runId}));
  return {status:'complete_failed'};
 };
 // a running answer without its Films (the envelope form) cannot be worked: the run is closed, not left holding the lease
 if(run&&(plan.kind==='envelope'||!plan.films?.length)){await complete('manifest_unusable');return {status:'stopped',mode,reason:'manifest_unusable',runId:run.runId,results:[]};}
 if(!plan.films?.length)return {status:'idle',reason:plan.reason||plan.status||'no_films',...(plan.skipped?.length?{results:plan.skipped}:{})};
 const results=[...(picked?plan.skipped:[])];let stop=null,unexpected=0;
 const serial=serialQueue();
 // Paid work of one Film. Its item is the step's stored result, so nothing that fails later pays for it again.
 const compute=(film,index)=>step.do('film-'+index,picked&&(arms||payload.compareModels||payload.draftProfile)?COMPARE_STEP:FILM_STEP,async()=>{
  const alive=async()=>{
   const paused=await patient(()=>backgroundHeld(env,'predictions'));
   if(paused)throw new SourceStop(heldReason(paused));
   if(!(await patient(()=>spendState(env,now()))).allowed)throw new SourceStop('quota');
   if(!write)return;
   const beat=await serial(()=>patient(()=>ports.post('/api/enrichment/heartbeat',{runId:run.runId})));
   if(beat.status!=='running')throw new SourceStop('lease_lost');
  };
  try{
   await alive();
   if(arms)return await computeArms(env,{film,profile:plan.profile,filmId:plain(film.filmId),arms,now,fetchImpl,alive,patient,serial});
   const computed=await computeFilm(env,{film,profile:plan.profile,filmId:plain(film.filmId),write,now,fetchImpl,alive,patient,serial,draft:picked&&payload.draftProfile&&typeof payload.draftProfile==='object'?payload.draftProfile:null,compare:picked&&Array.isArray(payload.compareModels)?Object.keys(COMPARE_MODELS).filter(model=>payload.compareModels.includes(model)):[]});
   if(picked){const prediction=computed.item.prediction;return {...(computed.compared?{compared:computed.compared}:{}),filmId:film.filmId,title:film.modelMetadata?.title??null,failed:computed.failed??null,rating:prediction.predictedRating??null,p4:prediction.probability4Plus??null,basis:computed.item.assessment?.ratingBasis??null,webChars:computed.webChars??null,color:computed.color??null};}
   if(!write)return {filmId:film.filmId,failed:computed.failed??null,issues:computed.failed?[]:ports.validate(computed.item,film),prediction:computed.item.prediction,basis:computed.item.assessment?.ratingBasis??null};
   return {filmId:film.filmId,item:computed.item};
  }catch(error){
   // the Film is left unsubmitted, so no retry attempt of the Film is consumed
   if(error?.name==='SourceStop')return {stop:error.reason};
   console.warn(JSON.stringify({event:'prediction_executor_film_failed',filmId:film.filmId,name:String(error?.name||'Error')}));
   if(STORAGE_FAULT.test(String(error?.message)+' '+String(error?.cause?.message)))return {stop:'runner_aborted'};
   if(!write)return {filmId:film.filmId,failed:'unexpected',unexpected:true,issues:[]};
   // A Film that fails by itself takes a retry attempt and its backoff, so it cannot be selected and paid for again and again.
   return {filmId:film.filmId,item:{filmId:film.filmId,prediction:{}},unexpected:true};
  }
 });
 // The batch submit commits Film by Film; a replay of the same items answers `already_current`, so the step may repeat.
 const submit=(name,rows)=>step.do(name,STEP,async()=>{
  const answer=await patient(()=>ports.post('/api/enrichment/batch/submit',{...run,items:rows.map(row=>row.item)}));
  // ADR 0325: the Taste Profile moved under the run; the next portion is computed under the new one
  if(answer.code==='profile_changed')return {stop:'profile_changed'};
  // a refused submit (no results) means the run is no longer ours to write
  if(!answer.results)return {stop:answer.code==='lease_lost'||answer.status==='lease_lost'?'lease_lost':answer.code==='contract_changed'?'runner_aborted':'storage_error'};
  const statusOf=new Map(answer.results.map(result=>[plain(result.filmId),result.status]));
  return {statuses:rows.map(row=>statusOf.get(plain(row.filmId))??'unknown'),...(answer.mustComplete?{stop:answer.stopReason||'storage_error'}:{})};
 });
 try{
  for(let first=0;first<plan.films.length&&!stop;first+=CONCURRENCY){
   // every Film of the group is let finish, so no paid call is left running behind a stop
   const settled=await Promise.allSettled(plan.films.slice(first,first+CONCURRENCY).map((film,at)=>compute(film,first+at)));
   const outs=settled.filter(one=>one.status==='fulfilled').map(one=>one.value),ready=outs.filter(out=>out.filmId);
   for(const out of outs){
    if(out.stop)stop??=out.stop;
    if(!out.filmId)continue;
    unexpected=out.unexpected?unexpected+1:0;
    if(unexpected>=MAX_UNEXPECTED)stop??='runner_aborted';
   }
   // a Film step that itself failed ends the portion, after its neighbours' items are submitted
   if(outs.length<settled.length)stop??='runner_aborted';
   if(!write){results.push(...ready);continue;}
   // what is already paid for is submitted even when a neighbour stopped the portion
   if(stop==='lease_lost')break;
   let part=0;
   for(const rows of bodyChunks(ready)){
    const sent=await submit('submit-'+first+'-'+part++,rows);
    if(sent.statuses)results.push(...rows.map((row,at)=>({filmId:row.filmId,status:sent.statuses[at],...(row.unexpected?{unexpected:true}:{})})));
    if(sent.stop){stop=sent.stop;break;}
   }
  }
 }catch{stop='runner_aborted';}
 const closed=run?await complete(stop&&!PAUSE_STOPS.has(stop)?stop:null):null;
 // a Film was committed or recorded failed and nothing stopped: the next portion starts now, not at the next tick
 const progressed=(closed?.counts?.created??0)+(closed?.counts?.recalculated??0)+(closed?.counts?.failed??0)>0;
 if(run&&payload?.continuous&&!stop&&progressed)await step.do('next',STEP,()=>startInstance(env,'px-next-'+run.runId));
 return {status:stop?'stopped':'done',mode,...(stop?{reason:stop}:{}),...(run?{runId:run.runId}:{}),results};
}

// AIR-1231: the bounded collection backfill of existing Films, behind its own variable. `after` continues from the previous answer.
export async function backfillCollections(env,payload,step,{fetchImpl=fetch,now=()=>new Date().toISOString()}={}){
 if(env?.PREDICTION_COLLECTION_BACKFILL!=='on')return {status:'off'};
 const limit=Number.isInteger(payload.limit)&&payload.limit>=1&&payload.limit<=COLLECTION_PAGE?payload.limit:COLLECTION_PAGE;
 return step.do('collections',STEP,async()=>{
  const held=await backgroundHeld(env,'predictions');
  if(held)return {status:'paused',reason:heldReason(held)};
  if(!await readSpend(env,now()))return {status:'paused',reason:'schema_missing'};
  const rows=await readCollectionBacklog(env,{after:typeof payload.after==='string'?payload.after:'',limit});
  let written=0,unknown=0,after=null;
  for(const [index,row] of rows.entries()){
   const paused=index&&index%PAUSE_EVERY===0?await backgroundHeld(env,'predictions'):null;
   if(paused)return {status:'paused',reason:heldReason(paused),written,unknown,after};
   const movie=/^\d+$/.test(row.tmdb_id)?await readTmdbMovie(env,row.tmdb_id,fetchImpl):{known:false};
   // a rate limit ends the page before this Film; anything else unobserved is skipped and left for a later pass
   if(movie.status===429)return {status:'rate_limited',written,unknown,after};
   if(movie.known){await writeFilmCollection(env,{filmId:row.film_id,tmdbId:row.tmdb_id,collectionId:movie.collectionId,now:now()});written++;}else unknown++;
   after=row.film_id;
  }
  return {status:rows.length<limit?'complete':'more',written,unknown,after};
 });
}
