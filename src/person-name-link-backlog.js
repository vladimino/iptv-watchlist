// AIR-1311 (ADR 0276 amendment): the backlog run of the name link with the `en-US` TMDB name, over the Films that store a Letterboxd credit whose Person holds no TMDB id.
// INERT unless the owner sets `PERSON_NAME_LINK_ENGLISH` to `preview` or `on`: nothing is read. The owner's pause of `people` holds it.
// One call walks one page of Films from a stored cursor (`projection_run`). The Letterboxd side is the STORED credits and their stored names (no Letterboxd request); TMDB is asked once per Film that needs it.
// `preview` counts and writes nothing but its own cursor row; `on` hands the same pairs to the per-Film linker (`linkFilmCreditNames`), with all its refusals. A change of mode starts a new lap; a finished lap rests.
import {database,many,one} from './film-person-authority.js';
import {backgroundHeld} from './background-pause.js';
import {countingEnv} from './catalog-enrichment-drain.js';
import {readPersonSchema} from './canonical-person-key.js';
import {PersonSearchIndex,readyVerdict,READY_SQL} from './person-search-index-access.js';
import {PERSON_NAMESAKE_CAP} from './domain/canonical-person-membership.js';
import {linkFilmCreditNames,readTvLinkAnchor} from './canonical-person-name-link.js';
import {fetchTmdbEnglishCredits,fetchTmdbTv} from './catalog-enrichment-sources.js';
import {needsEnglishNames,withEnglishNames} from './domain/person-name-link.js';

export const NAME_LINK_BACKLOG_PROJECTION='person_name_link_backlog';
// The version of the merge rules (AIR-1311 added the contained name, then the rules of the hourly merge): a lap made or rested under another one starts again, once.
export const NAME_LINK_BACKLOG_RULE=3;
// There is NO cap on Films, TMDB requests or pairs of a run: a run goes on until the lap ends or a Cloudflare limit is near, and the next firing resumes from the cursor.
// Workers Paid: 10,000 subrequests per invocation by default (a D1 query or batch and a fetch are one each), shared with the other work of the same firing, so 1,000 are left to it;
// 15 minutes of wall time per cron firing, which is also the interval of this one, so a run stops at 14; a D1 value holds 2,000,000 bytes (the state row).
export const NAME_LINK_BACKLOG_SUBREQUESTS=10000-1000;
export const NAME_LINK_BACKLOG_MILLIS=14*60*1000;
const STATE_BYTES=1900000;
// what one more writing batch of the linker may need
const WRITE_HEADROOM=200;
// after this many failed requests in a row for one Film it is counted as failed and passed, so it never holds the lap; a cooldown or rate limit says nothing about the Film and is not counted
export const NAME_LINK_BACKLOG_ATTEMPTS=3;
// the size of one read of Films, not a bound of the run: the cursor is stored after each
const PAGE=100;

// The message of a failed run for the log: quoted values, ids of People and Films and URLs are removed (no personal data), then it is truncated.
export const failureMessage=error=>String(error?.message??error??'').replace(/'[^']*'|"[^"]*"|\b(?:person|film):[^\s,;)\]]+|https?:\/\/\S+/g,'?').slice(0,200);

export const nameLinkBacklogMode=env=>(['preview','on'].includes(env?.PERSON_NAME_LINK_ENGLISH)?env.PERSON_NAME_LINK_ENGLISH:'off');

const FILM_SQL='SELECT id FROM film WHERE id>? ORDER BY id LIMIT ?';
// CROSS JOIN and `+e.scheme` keep the Person's records as the outer loop: without statistics (D1 has none) SQLite took the key index on `scheme` alone and read every `tmdb_person` id once per credit, which failed every run in production.
const HELD_TMDB="EXISTS (SELECT 1 FROM person_record m WHERE m.person_id=c.person_id AND m.record_id GLOB 'person:tmdb_*') OR EXISTS (SELECT 1 FROM person_record m CROSS JOIN person_record_external_id e ON e.record_id=m.record_id WHERE m.person_id=c.person_id AND +e.scheme='tmdb_person' AND e.trusted=1 AND e.conflicting=0)";
const CREDITS_SQL='SELECT c.film_id AS film_id,c.record_id AS record_id,c.role AS role,c.person_id AS person_id,CASE WHEN '+HELD_TMDB+" THEN 0 ELSE 1 END AS unlinked FROM json_each(?) j CROSS JOIN film_person_credit_record c ON c.film_id=j.value WHERE c.record_id GLOB 'person:actor/*' OR c.record_id GLOB 'person:director/*'";
const NAMES_SQL="SELECT DISTINCT a.record_id AS record_id,a.value AS value FROM json_each(?) j CROSS JOIN person_record_alias a ON a.record_id=j.value AND a.kind='name' AND a.source IN ('letterboxd','legacy')";
const ANCHOR_SQL="SELECT e.film_id AS film_id,e.value AS value FROM json_each(?) j CROSS JOIN film_external_id e ON e.film_id=j.value WHERE e.scheme='tmdb' AND e.trusted=1 AND e.conflicting=0";
const TMDB_IDS_SQL="SELECT r.person_id AS person_id,e.value AS value FROM json_each(?) j CROSS JOIN person_record r ON r.person_id=j.value CROSS JOIN person_record_external_id e ON e.record_id=r.record_id WHERE e.scheme='tmdb_person' AND e.trusted=1 AND e.conflicting=0";

// a short stable digest (FNV-1a), only to remember what was already counted
function short(text){
 let hash=0x811c9dc5;
 for(let index=0;index<text.length;index+=1)hash=Math.imul(hash^text.charCodeAt(index),0x01000193)>>>0;
 return hash.toString(36);
}
const fresh=mode=>({rule:NAME_LINK_BACKLOG_RULE,mode,after:'',done:false,films:0,filmsFailed:0,tmdbCalls:0,counts:{merge:0,claim:0,different:0,refused:0,unresolved:0},seen:{found:[],missed:[],pairs:[]}});
async function readState(db,mode){
 const row=await one(db,'SELECT summary_json FROM projection_run WHERE projection=?',[NAME_LINK_BACKLOG_PROJECTION]);
 try{const value=JSON.parse(row?.summary_json??'null');if(value?.rule===NAME_LINK_BACKLOG_RULE&&value.mode===mode&&typeof value.after==='string')return value;}catch{/* an unreadable state starts again */}
 return fresh(mode);
}
// past the D1 value limit the oldest remembered People are forgotten, and a count may then repeat
function fitted(state){
 let text=JSON.stringify(state);
 while(text.length>STATE_BYTES){for(const list of Object.values(state.seen))list.splice(0,Math.ceil(list.length/10));text=JSON.stringify(state);}
 return text;
}
const writeState=(db,state)=>db.prepare('INSERT INTO projection_run (projection,summary_json) VALUES (?,?) ON CONFLICT(projection) DO UPDATE SET summary_json=excluded.summary_json').bind(NAME_LINK_BACKLOG_PROJECTION,fitted(state)).run();

// The pairs of the found People with a namesake who holds ANOTHER TMDB id: different humans, which «Возможные дубли» no longer offers.
async function differentPairs(db,found){
 if(!found.length||readyVerdict((await many(db,READY_SQL,[]))[0]).state!=='open')return [];
 const query=PersonSearchIndex.namesakesOf(JSON.stringify(found.map(item=>item.personId)),PERSON_NAMESAKE_CAP);
 const namesakes=(await many(db,query.sql,query.params)).filter(row=>row.other_id!==null);
 if(!namesakes.length)return [];
 const ids=new Map();
 for(const row of await many(db,TMDB_IDS_SQL,[JSON.stringify([...new Set(namesakes.map(item=>item.other_id))])]))ids.set(row.person_id,(ids.get(row.person_id)||new Set()).add(row.value));
 const own=new Map(found.map(item=>[item.personId,item.tmdbId]));
 return namesakes.filter(row=>ids.has(row.other_id)&&!ids.get(row.other_id).has(own.get(row.person_id))).map(row=>[row.person_id,row.other_id].sort().join(' '));
}

// -> {state: 'off'|'held'|'inactive'|'rested'|'done'|'stopped', films, tmdbCalls, written, subrequests}
export async function advanceNameLinkBacklog(rawEnv,{now=Date.now(),clock=Date.now,coordinator=null,fetchImpl=fetch,subrequests=NAME_LINK_BACKLOG_SUBREQUESTS,millis=NAME_LINK_BACKLOG_MILLIS,page=PAGE}={}){
 const out={state:'done',films:0,tmdbCalls:0,written:0,subrequests:0};
 const mode=nameLinkBacklogMode(rawEnv);
 if(mode==='off')return {...out,state:'off'};
 if(await backgroundHeld(rawEnv,'people'))return {...out,state:'held'};
 // every D1 round trip and every request of this run, against the subrequest limit of the invocation
 const counted=countingEnv(rawEnv),env=counted.env;
 let fetched=0;
 const send=(...args)=>{fetched+=1;return fetchImpl(...args);};
 const used=()=>counted.counter.calls+fetched;
 const startedAt=clock();
 const spent=(headroom=0)=>used()+headroom>=subrequests||clock()-startedAt>=millis;
 const db=database(env),schema=await readPersonSchema(env);
 if(!db||schema.verdict!=='ready'||schema.mode!=='canonical')return {...out,state:'inactive'};
 const state=await readState(db,mode);
 if(state.done)return {...out,state:'rested'};
 const found=new Set(state.seen.found);
 const missed=new Set(state.seen.missed);
 const pairs=new Set(state.seen.pairs);
 const save=async()=>{state.updatedAt=new Date(now).toISOString();state.seen={found:[...found],missed:[...missed],pairs:[...pairs]};await writeState(db,state);};
 const slugOf=record=>record.slice(record.indexOf('/')+1);
 // a preview stores no id, so a Person already found on an earlier Film is not asked about again, as after a real link
 const open=row=>Number(row.unlinked)===1&&!found.has(short(slugOf(row.record_id)));
 let stopped=false;
 while(!stopped&&!state.done){
  const films=(await many(db,FILM_SQL,[state.after,page])).map(row=>row.id);
  const credits=new Map();
  if(films.length)for(const row of await many(db,CREDITS_SQL,[JSON.stringify(films)]))credits.set(row.film_id,[...(credits.get(row.film_id)||[]),row]);
  const wanted=films.filter(filmId=>(credits.get(filmId)||[]).some(open));
  const movies=new Map(wanted.length?(await many(db,ANCHOR_SQL,[JSON.stringify(wanted)])).map(row=>[row.film_id,String(row.value)]):[]);
  for(const filmId of films){
   const list=credits.get(filmId)||[];
   if(list.some(open)){
    if(spent()){stopped=true;break;}
    if(await backgroundHeld(env,'people')){stopped=true;break;}
    const movie=movies.get(filmId),tv=movie?null:await readTvLinkAnchor(db,filmId),id=movie||tv;
    const names=id?await many(db,NAMES_SQL,[JSON.stringify([...new Set(list.map(row=>row.record_id))])]):[];
    const letterboxd=list.flatMap(row=>names.filter(name=>name.record_id===row.record_id).map(name=>({role:row.role,key:slugOf(row.record_id),name:name.value})));
    let linked=null;
    if(id&&letterboxd.length){
     out.tmdbCalls+=1;state.tmdbCalls+=1;
     const answer=await (tv?fetchTmdbTv:fetchTmdbEnglishCredits)(env,{id,coordinator,fetchImpl:send});
     // an upstream that does not answer is asked again by the next run: the cursor stays before this Film
     if(answer.status==='transport'){
      const waiting=['upstream_cooldown','rate_limited'].includes(answer.reason);
      const failures=(state.failing?.filmId===filmId?state.failing.count:0)+(waiting?0:1);
      if(failures<NAME_LINK_BACKLOG_ATTEMPTS){state.failing={filmId,count:failures};stopped=true;break;}
     }
     delete state.failing;
     if(answer.status==='ok'&&answer.credits?.status==='ok'){
      const items=answer.credits.items;
      linked=await linkFilmCreditNames(env,{filmId,tmdbId:id,tmdbScheme:tv?'tmdb_tv':'tmdb',letterboxd,
       // the `name` of this answer is the English one
       tmdb:needsEnglishNames({letterboxd,tmdb:items})?withEnglishNames(items,items):items,
       at:new Date(now).toISOString(),preview:mode==='preview',canWrite:async()=>!spent(WRITE_HEADROOM)&&!await backgroundHeld(env,'people')});
      if(linked.state==='inactive'||linked.state==='unavailable'){stopped=true;break;}
     }else state.filmsFailed+=1;
    }
    const results=linked?[...linked.linked.map(item=>({...item,kind:'merge'})),...linked.claimed.map(item=>({...item,kind:'claim'}))]:[];
    const news=[];
    for(const item of results){
     const mark=short(item.slug);
     if(found.has(mark))continue;
     found.add(mark);state.counts[item.kind]+=1;news.push(item);
     // a Person counted unresolved on an earlier Film leaves that count
     if(missed.delete(mark))state.counts.unresolved-=1;
    }
    for(const pair of await differentPairs(db,news)){const mark=short(pair);if(!pairs.has(mark)){pairs.add(mark);state.counts.different+=1;}}
    const refused=new Set((linked?.conflicts||[]).map(item=>item.slug));
    const already=new Set((linked?.already||[]).map(item=>item.slug));
    for(const row of list.filter(open)){
     const slug=slugOf(row.record_id),mark=short(slug);
     if(found.has(mark)||already.has(slug)||missed.has(mark)||missed.has('!'+mark))continue;
     const key=refused.has(slug)?'!'+mark:mark;
     missed.add(key);state.counts[refused.has(slug)?'refused':'unresolved']+=1;
    }
    // a later match of a refused Person takes it back out of the count
    for(const item of news)if(missed.delete('!'+short(item.slug)))state.counts.refused-=1;
    if(mode==='on')out.written+=results.length;
    // pairs left over (the platform budget or the pause): the Film is read again
    if(linked?.deferred.length){stopped=true;break;}
   }
   out.films+=1;state.films+=1;state.after=filmId;
  }
  if(!stopped&&films.length<page)state.done=true;
  await save();
 }
 out.subrequests=used();
 if(out.tmdbCalls||state.done)console.log(JSON.stringify({event:'person_name_link_backlog',mode,done:state.done,films:state.films,filmsFailed:state.filmsFailed,tmdbCalls:state.tmdbCalls,...state.counts}));
 return stopped?{...out,state:'stopped'}:out;
}
