// ADR 0248 decisions 6 to 8 and 14: the `availability` section of FilmAggregateV1 read by `film.id`. DORMANT: nothing calls it; the aggregate still serves its storage-id section.
// It takes the place of that section's one call and has its signature apart from the last argument: (counted db, the section's reserved fence, the request's own identity resolution).
// It reads the shared by-film reader for the resolved survivor and never a legacy storage key: one statement before, the same statement after every other section read, the same number of statements as the
// section it replaces. Every D1 failure other than absent columns is thrown to the aggregate's section guard, which types it and returns the reservation.
//
// Consumers of the section keep what they read: `status`, `source`, `reason`, `token` {programmeRunId, generation, shows} and `current` with the same seven fields and order. Added are
// - `coverage` {status: 'known_only'|'incomplete', reasons}: `incomplete` always comes with `status: 'partial'`, so a consumer that accepts only `present` treats the shows as unproved;
// - `lifecycle`: the ADR 0114 state of the KNOWN shows at the read instant, with the runtime of canonical metadata, in the shape of the catalog `availability` field. Beside an incomplete coverage it is
//   not a complete answer: its `unavailable` means "no known show", never "nothing is available".
import {availabilityOfResolution} from './availability-reader.js';
import {one} from './film-person-authority.js';

const SOURCE='published_epg';
const unavailable=reason=>({status:'unavailable',reason,token:null,tokenStatus:'unavailable'});
// The reasons the replaced section already had keep their names; every other coverage reason is served under its own.
const SECTION_REASON={cap_exhausted:'shows_limit',alias_overflow:'budget_exceeded'};
const MARKER_REASON={published_marker_invalid:'published_epg_unavailable'};
const reasonOf=reasons=>SECTION_REASON[Object.keys(SECTION_REASON).find(reason=>reasons.includes(reason))]??reasons[0];
const NO_COLUMN=/no such column/i;

export async function availabilitySectionByFilmId(db,fence,resolution,{nowMs=Date.now()}={}){
 // A Film with no authorized Letterboxd or TMDB movie id cannot own a referenced row: nothing is read and nothing is claimed.
 if(!resolution.authorized.letterboxd_lid.length&&!resolution.authorized.tmdb_movie.length)return {section:{status:'unknown',reason:'no_authorized_alias',source:SOURCE,token:null,tokenStatus:'unavailable'}};
 const statement=availabilityOfResolution(resolution);
 const read=async()=>statement.read(await one(db,statement.sql,statement.params),nowMs);
 let answer;
 try{answer=await read();}
 catch(error){if(NO_COLUMN.test(String(error?.message??error)))return {section:unavailable('availability_schema_absent')};throw error;}
 if(answer.status==='unavailable')return {section:unavailable(MARKER_REASON[answer.reason]??answer.reason)};
 const {film,marker,token}=answer,{state,label,appearsAt,appearsAtKnown,appearsAtEstimated,archiveUntil,onAir}=film.availability;
 const section={
  status:film.partial?'partial':'present',source:SOURCE,token:{programmeRunId:marker.programmeRunId,generation:marker.generation,shows:token},
  current:film.shows.map(show=>({storageId:show.filmId,channelId:show.channelId,channel:show.channel,startMs:show.startMs,endMs:show.endMs,epgTitle:show.epgTitle,basis:show.basis})),
  ...(film.partial?{reason:reasonOf(film.reasons)}:{}),
  coverage:{status:film.coverage,reasons:film.reasons},
  lifecycle:{state,label,appearsAt,appearsAtKnown,appearsAtEstimated,archiveUntil,onAir},
 };
 // The token covers the marker, the rows, the runtime, the probes and the whole identity read-set with its veto ledger, so a bind, a correction, a redirect, a claim or a ledger change moves it.
 const after=async()=>fence.redeem()&&(await read()).token===token;
 return {section,after};
}
