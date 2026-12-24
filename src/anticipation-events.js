// AIR-1066: the «Особо жду» bell write and its `anticipated` / `unanticipated` Event, ONE D1 batch (ADR 0240 decision 2 (a)). The only writer of an owner bell click.
// The Event insert of the shared publisher carries the subscription change as its checked witness: the statement must change exactly one row, else the whole batch (Event included) is rolled back.
// So a change and its Event are both committed or neither is: nothing can be owed, there is no second witness, outbox or census carrier, and nothing can be published twice.
// A request that changes nothing publishes nothing. The manual watched mark, the Diary consumption and the merge rule do not come here and publish nothing.
import {database} from './film-person-authority.js';
import {publishEvent} from './event-record-store.js';
import {anticipationChangeStatement,clearAnticipation,readAnticipation} from './film-anticipation.js';
import {touchFilm} from './personal-updated.js';

// The stored facts the Event names besides the ids: the original title (the label rule) and the year.
export async function readAnticipationFilmFacts(env,filmId){
 const row=await database(env).prepare('SELECT f.original_title AS original,m.year AS year FROM film f LEFT JOIN film_metadata m ON m.film_id=f.id WHERE f.id=?').bind(filmId).first();
 return {originalTitle:typeof row?.original==='string'&&row.original.trim()?row.original.trim():null,year:Number.isInteger(row?.year)?row.year:null};
}

const eventType=anticipated=>anticipated?'anticipated':'unanticipated';

// Pure. The Film reference of the Event: the Letterboxd id, else the TMDB movie id (both open the Film page), else the film id. `film` = {filmId,lid,tmdb,title,year}.
// The reference carries no `film_id` column: that foreign key would refuse a later merge of the Film, which must move the subscription (ADR 0285 decision 5). The id is kept in `details`.
export function anticipationEventInput({anticipated,film,at,id}){
 const sourceRef=film.lid||(film.tmdb?'tmdb_'+film.tmdb:film.filmId);
 const sourceKind=film.lid?'letterboxd':film.tmdb?'tmdb':'film_id';
 return {id,type:eventType(anticipated),occurredAt:at,phase:null,details:{filmId:film.filmId},
  refs:[{role:'film',ord:0,sourceKind,sourceRef,title:film.title??null,year:film.year??null,...(film.tmdb?{tmdb:String(film.tmdb)}:{})}],sources:[]};
}

// -> the state read back: {filmId,anticipated,subscribedAt}. `describe()` answers the Event's Film and is called only when the state is about to change.
// An Event that cannot be published refuses the whole change (the caller answers unavailable); the owner's click repeats it.
export async function setAnticipationVisible(env,filmId,anticipated,describe,{now=Date.now,publish=publishEvent}={}){
 const before=await readAnticipation(env,filmId);
 if(before.anticipated===anticipated){
  if(!anticipated)await clearAnticipation(env,filmId);
  return before;
 }
 const ms=now();
 const input=anticipationEventInput({anticipated,film:await describe(),at:new Date(ms).toISOString(),id:crypto.randomUUID()});
 try{await publish(env,input,{witness:[anticipationChangeStatement(env,filmId,anticipated,ms)]});}
 catch(error){
  // A competing request made the same change first (the witness changed nothing), or the reply of a committed batch was lost: the asked state holds and its Event was committed with it.
  const after=await readAnticipation(env,filmId);
  if(after.anticipated!==anticipated)throw error;
 }
 // AIR-1035: the change is committed, so the Film moves up in «Недавно изменялись».
 await touchFilm(env,filmId,new Date(ms).toISOString());
 return readAnticipation(env,filmId);
}
