// ADR 0318: what the executor reads for one Film: TMDB (Wikidata id and series), Wikipedia (the plot, AIR-1232), Cloudflare Web Search, and the owner's ratings of series and similar Films.
import {many,database} from './film-person-authority.js';

// A generic client name with the public repository; never a personal address.
export const USER_AGENT='iptv-watchlist-bot/1.0 (https://github.com/vladimino/iptv-watchlist)';
export const SEARCH_PROVIDER='ceramic';
export const SEARCH_USD=0.002;          // the ADR 0318 estimate per query; the billed amount is in the AI Gateway
export const WEB_MAX_CHARS=6000;
const WIKI_MAX_CHARS=12000,TIMEOUT_MS=10000;
const MAX_BODY_BYTES=2_000_000,SEARCH_TIMEOUT_MS=60000;

// Both far below the 12-minute runner lease.
export async function within(work,ms){
 let timer;
 try{return await Promise.race([work,new Promise((resolve,reject)=>{timer=setTimeout(()=>reject(new Error('timeout')),ms);})]);}
 finally{clearTimeout(timer);}
}
export async function readCapped(response,max=MAX_BODY_BYTES){
 const chunks=[];let size=0;
 for await(const chunk of response.body??[]){
  size+=chunk.length;
  if(size>max)throw new Error('response_too_large');
  chunks.push(chunk);
 }
 const bytes=new Uint8Array(size);let at=0;
 for(const chunk of chunks){bytes.set(chunk,at);at+=chunk.length;}
 return JSON.parse(new TextDecoder().decode(bytes));
}

export class SourceStop extends Error{constructor(reason){super(reason);this.name='SourceStop';this.reason=reason;}}

async function getJson(fetchImpl,url,headers){
 try{
  const response=await fetchImpl(url,{headers,signal:AbortSignal.timeout(TIMEOUT_MS)});
  return {status:response.status,body:response.ok?await readCapped(response):null};
 }catch{return {status:0,body:null};}
}
export const tmdbIdOf=metadata=>/themoviedb\.org\/movie\/(\d+)/.exec(String(metadata?.tmdbUri??''))?.[1]??null;

// TMDB marks black-and-white films with a keyword. The keyword is often missing on lesser-known films, so its absence is unknown, never "colour".
const BLACK_AND_WHITE=/^black[ -](and|&)[ -]white$/i;
// One request answers the Wikidata id, the series and the black-and-white keyword of a movie. `known:false`: nothing was observed, so nothing may be stored.
export async function readTmdbMovie(env,tmdbId,fetchImpl=fetch){
 if(!tmdbId||!env.TMDB_API_READ_ACCESS_TOKEN)return {known:false};
 const {status,body}=await getJson(fetchImpl,'https://api.themoviedb.org/3/movie/'+tmdbId+'?append_to_response=external_ids,keywords',{Authorization:'Bearer '+env.TMDB_API_READ_ACCESS_TOKEN,Accept:'application/json'});
 if(!body)return {known:false,status};
 return {known:true,titles:[body.title,body.original_title].filter(Boolean),wikidataId:body.external_ids?.wikidata_id||null,imdbId:body.external_ids?.imdb_id||null,language:body.original_language||null,countries:Array.isArray(body.origin_country)?body.origin_country:[],collectionId:Number.isInteger(body.belongs_to_collection?.id)?body.belongs_to_collection.id:null,
  ...(body.keywords?.keywords?.some?.(keyword=>BLACK_AND_WHITE.test(String(keyword?.name??'').trim()))?{blackAndWhite:true}:{})};
}

// en, ru and the original language; the longest article wins. A refusal by Wikimedia skips Wikipedia for this Film (no retry loop).
export async function readWikipedia({wikidataId,language},fetchImpl=fetch){
 const none={ref:null,text:'',partial:false};
 if(!/^Q\d+$/.test(wikidataId||''))return none;
 const headers={'User-Agent':USER_AGENT,Accept:'application/json'};
 const entity=await getJson(fetchImpl,'https://www.wikidata.org/w/api.php?action=wbgetentities&props=sitelinks&format=json&ids='+wikidataId,headers);
 const links=entity.body?.entities?.[wikidataId]?.sitelinks||{};
 let best=none;
 for(const lang of [...new Set(['en','ru',/^[a-z]{2,3}$/.test(language||'')?language:'en'])]){
  const title=links[lang+'wiki']?.title;
  if(!title)continue;
  const page=await getJson(fetchImpl,'https://'+lang+'.wikipedia.org/w/api.php?action=query&prop=extracts&explaintext=1&format=json&formatversion=2&titles='+encodeURIComponent(title),headers);
  if(page.status===429||page.status===503)break;
  const whole=String(page.body?.query?.pages?.[0]?.extract||''),text=whole.slice(0,WIKI_MAX_CHARS);
  const ref='https://'+lang+'.wikipedia.org/wiki/'+encodeURIComponent(title.replaceAll(' ','_'));
  if(ref.length<=500&&text.length>best.text.length)best={ref,text,partial:whole.length>text.length};
 }
 return best;
}

// One query (a named shadow arm passes its own). An empty credit balance or a rate limit pauses the run (SourceStop); it is never a Film failure.
export async function searchWeb(ai,metadata,ownQuery=null,{limit=5,maxChars=WEB_MAX_CHARS}={}){
 if(typeof ai?.websearch!=='function')throw new SourceStop('api_error');
 const query=ownQuery??[metadata.original||metadata.title,metadata.year,'film plot ending review'].filter(Boolean).join(' ');
 let response,body;
 try{
  response=await within(ai.websearch({gatewayId:'default',provider:SEARCH_PROVIDER,query,limit}),SEARCH_TIMEOUT_MS);
  if(response.ok)body=await within(readCapped(response,500_000),SEARCH_TIMEOUT_MS);
 }catch(error){throw new SourceStop(/credit|balance|quota|402|429|limit/i.test(String(error?.message))?'quota':'api_error');}
 if(!response.ok)throw new SourceStop(response.status===402||response.status===429?'quota':'api_error');
 // The documented answer is {items:[{url,title,description}],metadata}. Any other shape is an outage, never an empty result:
 // it was once read as one, and every paid search was thrown away unnoticed.
 const rows=body?.items;
 if(!Array.isArray(rows)){searchWarning('unknown_shape',{keys:Object.keys(body??{}).slice(0,10)});throw new SourceStop('api_error');}
 const out=[];let chars=0;
 for(const row of rows){
  const url=String(row?.url||'').slice(0,600),text=String(row?.description||row?.snippet||row?.text||'').slice(0,2000);
  if(!/^https:\/\/\S{1,480}$/.test(url)||!text||chars+text.length>maxChars)continue;
  chars+=text.length;out.push({url,title:String(row.title||'').slice(0,200),text});
 }
 // a paid search that gave no text is allowed (the Film may have none), but it must be visible in the logs
 if(!out.length)searchWarning('no_text',{items:rows.length});
 return out;
}
const searchWarning=(reason,facts)=>console.warn(JSON.stringify({event:'prediction_search_empty',reason,...facts}));

const RATED="SELECT p.film_id,p.value AS rating,p.updated_at,f.original_title AS title,m.year,m.genres_json FROM personal_fact p JOIN film f ON f.id=p.film_id LEFT JOIN film_metadata m ON m.film_id=p.film_id WHERE p.kind='rating' AND p.value IS NOT NULL AND p.film_id<>?";
const example=row=>({title:row.title,year:row.year,rating:Number(row.rating)});
// The values SQLite `json_each` gave: array items, object values or a scalar; NULL matches nothing.
const genres=json=>{if(!json)return [];const value=JSON.parse(json);return (value&&typeof value==='object'?Object.values(value):[value]).filter(genre=>genre!==null);};
const order=(a,b)=>a<b?-1:a>b?1:0;
// The owner's ratings of other parts of the series and, as weak context only, of Films sharing genres, taken from the high, middle and low
// ratings so that they do not all say "liked". The target's own rating is excluded (ADR 0318 decision 6).
const SIMILAR_BUCKETS=[rating=>rating>=4,rating=>rating===3.5,rating=>rating<=3];
// AIR-1314: the rating history is read ONCE per Film and selected here; the SQL selections of similar Films scanned it three times for every prediction.
export async function readExamples(env,filmId,seriesIds,limit=4){
 const db=database(env);
 const rated=await many(db,RATED,[filmId]);
 const [target]=await many(db,'SELECT genres_json FROM film_metadata WHERE film_id=?',[filmId]);
 const wanted=new Set(genres(target?.genres_json)),inSeries=new Set(seriesIds);
 const series=rated.filter(row=>inSeries.has(row.film_id)).sort((a,b)=>order(a.year??-Infinity,b.year??-Infinity)||order(a.film_id,b.film_id));
 const seen=new Set(series.map(row=>row.film_id));
 const ranked=rated.map(row=>({row,overlap:genres(row.genres_json).filter(genre=>wanted.has(genre)).length}))
  .sort((a,b)=>b.overlap-a.overlap||order(b.row.updated_at,a.row.updated_at));
 const similar=SIMILAR_BUCKETS.flatMap(inBucket=>ranked.filter(entry=>inBucket(Number(entry.row.rating))).slice(0,limit).filter(entry=>!seen.has(entry.row.film_id)&&entry.overlap>0).map(entry=>entry.row));
 return {series:series.map(example),similar:similar.map(example)};
}

// AIR-1231: Films with a trusted TMDB id and no stored series observation yet, one bounded page.
export const readCollectionBacklog=(env,{after='',limit})=>many(database(env),
 "SELECT x.film_id,x.value AS tmdb_id FROM film_external_id x WHERE x.scheme='tmdb' AND x.trusted=1 AND x.conflicting=0 AND x.film_id>? AND NOT EXISTS (SELECT 1 FROM film_tmdb_collection c WHERE c.film_id=x.film_id) ORDER BY x.film_id LIMIT ?",[after,limit]);
