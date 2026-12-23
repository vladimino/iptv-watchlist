// AIR-855 (ADR 0248 decisions 6 to 8 and 14, E5c): the availability fact of the Catalog Enrichment priority, read by `film.id` through the shared by-film reader. Its caller is `relevanceFacts`
// (catalog-enrichment-drain.js), which asks only for the Films whose class depends on the fact, and for a pick in slices in due order (`openAvailabilityPriority`). It is read-only and it is PRIORITY only: it never says whether a Film is eligible, and membership is not an input.
//
// The fact is three-valued, as `universalPriorityClass` reads it (ADR 0244 decision 5, O-1b):
//   true   a valid known show of the Film in the pinned generation, whatever the coverage beside it;
//   false  no known show, and the coverage of the Film is complete (`known_only`) on a pinned generation whose Discovery replay has finished. It is a priority fact and not the ADR 0232 proof of absence;
//   null   unknown: anything else (marker, schema, read failure, moved pin, refused or moved identity, unbound, stale or reference-less rows, a cap, an unfinished replay). Unknown is live, never background.
// There is no clock: it is about the generation and not about the ADR 0114 state of a show at an instant.
import {database,one} from './film-person-authority.js';
import {readAvailabilityByFilm} from './availability-reader.js';

// Films per by-film read, so that one read stays inside the reader's own statement budget. A larger pick is several reads of one pin.
export const AVAILABILITY_PRIORITY_PAGE=50;
// The pin and its write-once replay mark (ADR 0267 decision 2), read BEFORE the rows: a mark seen here cannot be younger than the rows read after it.
const PIN_SQL='SELECT a.programme_run_id AS run,a.generation AS generation,g.discovery_replayed_at AS replayed_at FROM published_epg_authority a JOIN published_epg_generation g ON g.programme_run_id=a.programme_run_id WHERE a.id=1';

// ONE PIN for several reads: a pick that asks in slices is still judged on one generation. -> read(ids): Map(film id -> true | false | null) for every requested id, or null when the pin moved, after which nothing any read said holds.
export function openAvailabilityPriority(env){
 let pin; // undefined: not read yet; read once, on the first read that asks for a Film
 return async filmIds=>{
  const ids=[...new Set(filmIds)],facts=new Map(ids.map(id=>[id,null]));
  if(!ids.length)return facts;
  if(pin===undefined){try{pin=await one(database(env),PIN_SQL);}catch{pin=null;}}
  // Until Discovery has assigned its slots to this run no Film can be shown to have none, and a known show has the class of an unknown one: nothing more is read.
  if(!pin?.replayed_at)return facts;
  for(let at=0;at<ids.length;at+=AVAILABILITY_PRIORITY_PAGE){
   // One valid show settles the fact, so one row per Film is asked for. The instant only feeds the lifecycle state, which is not used.
   const read=await readAvailabilityByFilm(env,ids.slice(at,at+AVAILABILITY_PRIORITY_PAGE),{nowMs:0,perFilmMax:1});
   // A pin that moved at any point leaves nothing known. Any other unavailable page (`films` is empty) leaves only its own Films unknown.
   if(read.reason==='generation_moved'||(read.marker&&(read.marker.programmeRunId!==pin.run||read.marker.generation!==Number(pin.generation))))return null;
   for(const film of read.films)facts.set(film.filmId,film.shows.length?true:film.coverage==='known_only'?false:null);
  }
  return facts;
 };
}

// One read of its own pin. -> Map(film id -> true | false | null) for every requested id.
export async function availabilityPriorityFacts(env,filmIds){
 return await openAvailabilityPriority(env)(filmIds)??new Map(filmIds.map(id=>[id,null]));
}
