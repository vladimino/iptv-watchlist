// ADR 0318: what the executor reads for one Film: TMDB (Wikidata id and series), Wikipedia (the plot, AIR-1232), Cloudflare Web Search, and the owner's ratings of series and similar Films.
import {many,database} from './film-person-authority.js';

// A generic client name with the public repository; never a personal address.
export const USER_AGENT='iptv-watchlist-bot/1.0 (https://github.com/vladimino/iptv-watchlist)';
export const SEARCH_PROVIDER='ceramic';
export const SEARCH_USD=0.002;          // the ADR 0318 estimate per query; the billed amount is in the AI Gateway
const WIKI_MAX_CHARS=12000,WEB_MAX_CHARS=6000,TIMEOUT_MS=10000;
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
 return {known:true,wikidataId:body.external_ids?.wikidata_id||null,language:body.original_language||null,collectionId:Number.isInteger(body.belongs_to_collection?.id)?body.belongs_to_collection.id:null,
  ...(body.keywords?.keywords?.some?.(keyword=>BLACK_AND_WHITE.test(String(keyword?.name??'').trim()))?{blackAndWhite:true}:{})};
}

// en, ru and the original language; the longest article wins. A refusal by Wikimedia skips Wikipedia for this Film (no retry loop).
export async function readWikipedia({wikidataId,language},fetchImpl=fetch){
 const none={ref:null,text:''};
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
  const text=String(page.body?.query?.pages?.[0]?.extract||'').slice(0,WIKI_MAX_CHARS);
  const ref='https://'+lang+'.wikipedia.org/wiki/'+encodeURIComponent(title.replaceAll(' ','_'));
  if(ref.length<=500&&text.length>best.text.length)best={ref,text};
 }
 return best;
}

// One query. An empty credit balance or a rate limit pauses the run (SourceStop); it is never a Film failure.
export async function searchWeb(ai,metadata){
 if(typeof ai?.websearch!=='function')throw new SourceStop('api_error');
 const query=[metadata.original||metadata.title,metadata.year,'film plot ending review'].filter(Boolean).join(' ');
 let response,body;
 try{
  response=await within(ai.websearch({gatewayId:'default',provider:SEARCH_PROVIDER,query,limit:5}),SEARCH_TIMEOUT_MS);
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
  if(!/^https:\/\/\S{1,480}$/.test(url)||!text||chars+text.length>WEB_MAX_CHARS)continue;
  chars+=text.length;out.push({url,title:String(row.title||'').slice(0,200),text});
 }
 // a paid search that gave no text is allowed (the Film may have none), but it must be visible in the logs
 if(!out.length)searchWarning('no_text',{items:rows.length});
 return out;
}
const searchWarning=(reason,facts)=>console.warn(JSON.stringify({event:'prediction_search_empty',reason,...facts}));

const RATED_FROM="FROM personal_fact p JOIN film f ON f.id=p.film_id LEFT JOIN film_metadata m ON m.film_id=p.film_id WHERE p.kind='rating' AND p.value IS NOT NULL AND p.film_id<>?";
const RATED='SELECT p.film_id,p.value AS rating,f.original_title AS title,m.year';
const OVERLAP=',(SELECT COUNT(*) FROM json_each(m.genres_json) g WHERE g.value IN (SELECT value FROM json_each((SELECT genres_json FROM film_metadata WHERE film_id=?)))) AS overlap ';
const example=row=>({title:row.title,year:row.year,rating:Number(row.rating)});
// The owner's ratings that can say something about the target: other parts of the series, Films of the same director or lead actors, and,
// as weak context only, Films sharing genres, taken from the high, middle and low ratings so that they do not all say "liked".
// The target's own rating is excluded by every query (ADR 0318 decision 6).
const LEAD_ACTORS=6;
const RELATED="SELECT p.film_id,p.value AS rating,f.original_title AS title,m.year,SUM(t.role='director') AS directors,SUM(t.role='actor') AS actors FROM film_person_credit t JOIN film_person_credit c ON c.person_id=t.person_id AND c.role=t.role AND c.film_id<>t.film_id JOIN personal_fact p ON p.film_id=c.film_id JOIN film f ON f.id=p.film_id LEFT JOIN film_metadata m ON m.film_id=p.film_id WHERE t.film_id=? AND p.kind='rating' AND p.value IS NOT NULL AND (t.role='director' OR (t.ordinal<? AND c.ordinal<?)) GROUP BY p.film_id ORDER BY directors DESC,actors DESC,p.updated_at DESC LIMIT ?";
const SIMILAR_BUCKETS=['p.value>=4','p.value=3.5','p.value<=3'];
export async function readExamples(env,filmId,seriesIds,limit=4){
 const db=database(env);
 const series=seriesIds.length?await many(db,RATED+' '+RATED_FROM+' AND p.film_id IN (SELECT value FROM json_each(?)) ORDER BY m.year',[filmId,JSON.stringify(seriesIds)]):[];
 const seen=new Set(series.map(row=>row.film_id));
 const related=(await many(db,RELATED,[filmId,LEAD_ACTORS,LEAD_ACTORS,8])).filter(row=>!seen.has(row.film_id));
 for(const row of related)seen.add(row.film_id);
 const similar=[];
 for(const bucket of SIMILAR_BUCKETS){
  const rows=await many(db,RATED+OVERLAP+RATED_FROM+' AND '+bucket+' ORDER BY overlap DESC,p.updated_at DESC LIMIT ?',[filmId,filmId,limit]);
  similar.push(...rows.filter(row=>!seen.has(row.film_id)&&Number(row.overlap)>0));
 }
 return {series:series.map(example),similar:similar.map(example),related:related.map(row=>({...example(row),shared:[Number(row.directors)?'режиссёр':null,Number(row.actors)?'актёры':null].filter(Boolean)}))};
}

// AIR-1231: Films with a trusted TMDB id and no stored series observation yet, one bounded page.
export const readCollectionBacklog=(env,{after='',limit})=>many(database(env),
 "SELECT x.film_id,x.value AS tmdb_id FROM film_external_id x WHERE x.scheme='tmdb' AND x.trusted=1 AND x.conflicting=0 AND x.film_id>? AND NOT EXISTS (SELECT 1 FROM film_tmdb_collection c WHERE c.film_id=x.film_id) ORDER BY x.film_id LIMIT ?",[after,limit]);
