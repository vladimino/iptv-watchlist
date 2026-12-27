// ADR 0287 (amends ADR 0236 section 5): the owner's priority for Persons. First the `TOP` Persons with whom the owner watched the most Films, then the Persons credited on Watchlist and current-programme Films. The rest of history
// stays background. The selection STARTS FROM THE FILMS AND THE WATCHED FACTS, never from the Person backlog, so it does not depend on where a Person stands among ~194k historical ones. Order of one load:
//   1 the `TOP` most watched (ties with the last of them included, `RANKED` rows at most), most watched first;  2 the Films added to the Watchlist in the last `HEAD_MS`;
//   3 the walk over the other Watchlist and programme Films (director and first `TOP_BILLED` actors of the Watchlist, then of the programme, then the rest of both).
// Within one set the TMDB units (portrait, then name) of all its Persons precede the Wikidata ones. No schema: the only stored value is one `projection_run` row (the walk and the ranking, recomputed every `RANK_MS` and at once when
// `TOP` differs from the stored one). One load is bounded: every read after the ranking is keyed by the Person ids of at most `PAGES` pages of `FILMS` Films or of the ranked list (primary-key and index seeks).
import {database,many,one} from './film-person-authority.js';
import {signalsOfPersons} from './person-enrichment-store.js';
import {WATCHED_FILM_IDS_SQL} from './person-film-facts.js';
import {notRemoved} from './film-removal-sql.js';

export const PRIORITY_CURSOR_PROJECTION='person_enrichment_priority_cursor';
export const HEAD_FILMS=5;
export const HEAD_MS=72*3600e3;
export const TOP=500;
export const RANKED=1000;
export const RANK_MS=6*3600e3;
export const FILMS=10;
export const PAGES=4;
export const TOP_BILLED=10;
export const WORK_LIMIT=25;
export const PRIORITY_REST_MS=600000;
export const BANDS=Object.freeze([{scope:'watchlist',top:true},{scope:'programme',top:true},{scope:'watchlist',top:false},{scope:'programme',top:false}]);

export const HEAD_SQL='SELECT film_id FROM watchlist_film WHERE updated_at>? ORDER BY updated_at DESC,film_id LIMIT ?';
export const WATCHLIST_PAGE_SQL='SELECT film_id FROM watchlist_film WHERE film_id>? ORDER BY film_id LIMIT ?';
export const PROGRAMME_PAGE_SQL="SELECT DISTINCT film_id FROM published_epg_member WHERE programme_run_id=(SELECT programme_run_id FROM published_epg_authority WHERE id=1 AND mode='d1' AND cutover='open' AND programme_run_id IS NOT NULL) AND kind IN ('programme','watchlist') AND film_id>? ORDER BY film_id LIMIT ?";
// The most watched Persons (watched as the public catalog counts it); `RANK()` keeps every Person tied with the `TOP`-th one. It reads every watched Film's credits (~230k rows), so it is stored and recomputed rarely.
export const RANK_SQL=`SELECT person_id FROM (SELECT c.person_id,COUNT(DISTINCT c.film_id) AS n,RANK() OVER (ORDER BY COUNT(DISTINCT c.film_id) DESC) AS place FROM (${WATCHED_FILM_IDS_SQL}) f CROSS JOIN film_person_credit_record c ON c.film_id=f.film_id WHERE ${notRemoved('f.film_id')} GROUP BY c.person_id) WHERE place<=? ORDER BY n DESC,person_id LIMIT ?`;
// billing order across the page: every Film's director and first actors before any Film's later ones
export const personsSql=top=>`SELECT c.person_id FROM json_each(?) j CROSS JOIN film_person_credit_record c ON c.film_id=j.value WHERE ${notRemoved('c.film_id')}${top?` AND (c.role='director' OR c.source_ordinal<${TOP_BILLED})`:''} GROUP BY c.person_id ORDER BY MIN(c.source_ordinal),c.person_id`;
// a merge retires Persons into a survivor (`person_redirect`, repointed on a later merge, so one hop): the cached ranking follows it at once, by primary-key seeks
export const REDIRECT_SQL='SELECT r.from_id,r.to_person_id FROM json_each(?) j CROSS JOIN person_redirect r ON r.from_id=j.value';
export const WORK_SQL=`SELECT w.person_id,w.part,w.source,w.status,w.cohort,w.plan_epoch,w.refresh_epoch,w.revision,w.failures,w.retry_at,w.due_since,w.source_version,(SELECT plan_epoch FROM person_enrichment_state p WHERE p.person_id=w.person_id AND p.part='person') AS parent_epoch FROM json_each(?) j CROSS JOIN person_enrichment_state w ON w.person_id=j.value AND w.part IN ('name','portrait') WHERE w.source IN ('ai','tmdb','wikidata') AND w.status IN ('due','deferred_repair') AND COALESCE(w.retry_at,'')<=? AND EXISTS (SELECT 1 FROM catalog_enrichment_scope WHERE scope='person' AND activated=1 AND enabled=1) AND (w.source<>'ai' OR (?=1 AND NOT EXISTS (SELECT 1 FROM person_enrichment_state k WHERE k.person_id=w.person_id AND k.part='name' AND k.source IN ('tmdb','wikidata') AND k.status IN ('due','deferred_repair','needs_attention')))) AND NOT EXISTS (SELECT 1 FROM enrichment_signal g INDEXED BY sqlite_autoindex_enrichment_signal_1 WHERE g.kind IN ('person_admitted','person_changed') AND g.subject=w.person_id AND g.state='pending' AND g.acked_version<g.version) ORDER BY w.source='ai',w.source<>'tmdb',j.key,w.part DESC LIMIT ?`;

const START=Object.freeze({band:0,after:'',found:false,restUntil:null,rankedAt:null,aiTop:'',size:TOP,top:[]});
const list=value=>Array.isArray(value)?value.filter(id=>typeof id==='string'):[];
async function readCursor(handle){
 const row=await one(handle,'SELECT summary_json FROM projection_run WHERE projection=?',[PRIORITY_CURSOR_PROJECTION]);
 let stored=null;
 try{stored=JSON.parse(row?.summary_json??'null');}catch{stored=null;}
 if(!Number.isInteger(stored?.band)||!BANDS[stored.band])return {...START};
 const text=value=>typeof value==='string'?value:null;
 return {band:stored.band,after:text(stored.after)??'',found:stored.found===true,restUntil:text(stored.restUntil),rankedAt:stored.size===TOP?text(stored.rankedAt):null,aiTop:stored.aiTop===null?null:text(stored.aiTop)??'',size:TOP,top:list(stored.top)};
}
const writeCursor=(handle,cursor)=>handle.prepare('INSERT INTO projection_run (projection,summary_json) VALUES (?,?) ON CONFLICT(projection) DO UPDATE SET summary_json=excluded.summary_json').bind(PRIORITY_CURSOR_PROJECTION,JSON.stringify(cursor)).run();

async function ranking(handle,now){
 // the catalog breaks ties by name, so every Person with the count of the `TOP`-th one is in the first set
 return {rankedAt:now,aiTop:'',top:(await many(handle,RANK_SQL,[TOP,RANKED])).map(row=>row.person_id)};
}

// -> {queue: due work of ONE set of priority Persons, consumed: signals consumed}. `consume(ids)` admits pending signals of those Persons (a Person with one has no runnable work yet); `aiItem(ids,after)` returns
// `{item,next}`: a queue item for the next AI page of those Persons (or null) and where that page ended (null: no more). An AI page is offered once a pass, so a Person the producer refuses never holds the walk; `key` and `skip` drop the units this run already failed to move. A walk page is passed only when nothing of it is runnable now.
export async function priorityWork(env,{now,aiOn=false,skip,key,consume,aiItem=null}){
 const handle=database(env);
 let consumed=0;
 const films=async(sql,params)=>(await many(handle,sql,params)).map(row=>row.film_id);
 async function look(ids,after=null){
  if(!ids.length)return {queue:[],waiting:false};
  consumed+=await consume(ids);
  const rows=await many(handle,WORK_SQL,[JSON.stringify(ids),now,aiOn?1:0,WORK_LIMIT]);
  const queue=rows.map(row=>({personId:row.person_id,part:row.part,source:row.source,status:row.status,cohort:row.cohort,planEpoch:Number(row.plan_epoch),parentEpoch:row.parent_epoch===null||row.parent_epoch===undefined?null:Number(row.parent_epoch),sourceVersion:row.source_version??null,refreshEpoch:Number(row.refresh_epoch),revision:Number(row.revision),failures:Number(row.failures),retryAt:row.retry_at??null,dueSince:row.due_since})).filter(work=>!skip.has(key(work)));
  if(queue.length)return {queue,waiting:false};
  // signals the step's budget did not reach keep the set: its Persons have no work rows until they are admitted
  const waiting=(await signalsOfPersons(env,{ids,now,limit:1})).length>0;
  const ai=!waiting&&aiOn&&aiItem&&after!==null?await aiItem(ids,after):null;
  return {queue:ai?.item?[ai.item]:[],waiting,aiNext:ai?ai.next:after};
 }
 const filmPersons=async(filmIds,top)=>filmIds.length?(await many(handle,personsSql(top),[JSON.stringify(filmIds)])).map(row=>row.person_id):[];
 const stored=await readCursor(handle);
 const next={...stored};
 if(!stored.rankedAt||Date.parse(now)-Date.parse(stored.rankedAt)>=RANK_MS)Object.assign(next,await ranking(handle,now));
 else{
  const moved=new Map((await many(handle,REDIRECT_SQL,[JSON.stringify(stored.top)])).map(row=>[row.from_id,row.to_person_id]));
  if(moved.size)next.top=[...new Set(stored.top.map(id=>moved.get(id)??id))];
 }
 const save=async()=>{if(JSON.stringify(next)!==JSON.stringify(stored))await writeCursor(handle,next);};
 const first=await look(next.top,next.aiTop);
 if(first.aiNext!==undefined)next.aiTop=first.aiNext;
 if(first.queue.length){await save();return {queue:first.queue,consumed};}
 const head=await look(await filmPersons(await films(HEAD_SQL,[new Date(Date.parse(now)-HEAD_MS).toISOString(),HEAD_FILMS]),false));
 if(head.queue.length){await save();return {queue:head.queue,consumed};}
 let queue=[];
 if(!next.restUntil||next.restUntil<=now){
  next.restUntil=null;
  for(let page=0;page<PAGES;page++){
   const band=BANDS[next.band];
   const ids=await films(band.scope==='watchlist'?WATCHLIST_PAGE_SQL:PROGRAMME_PAGE_SQL,[next.after,FILMS]);
   const found=await look(await filmPersons(ids,band.top),'');
   // an AI item carries its own Persons, so the walk passes its page at once (an unanswered retry returns as a due `ai` row) and it is not work that keeps the walk from resting
   if(found.queue.length||found.waiting){queue=found.queue;
    if(!found.queue[0]?.aiPage){next.found=true;break;}}
   if(ids.length===FILMS)next.after=ids[ids.length-1];
   else{
    next.after='';next.band=(next.band+1)%BANDS.length;
    if(next.band===0){if(!next.found)next.restUntil=new Date(Date.parse(now)+PRIORITY_REST_MS).toISOString();next.found=false;}
   }
   if(queue.length||next.restUntil)break;
  }
 }
 await save();
 return {queue,consumed};
}
