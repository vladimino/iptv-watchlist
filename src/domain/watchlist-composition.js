// ADR 0186 decisions 6 and O3 (AIR-569). The read-time composition of the Watchlist document: the MEMBERSHIP and ORDER come from the current Watchlist snapshot, the show rows and every stored film field come
// from the pinned programme generation. Pure: no storage, no clock, no write; a GET that calls it never writes or repairs (ADR 0107). The Worker bundle wraps it as `WatchlistComposition`.
//
// Rules (each is a contract test):
//  - Membership is compared by Letterboxd id, never by count. A 1-for-1 replacement changes the composed list although the length is the same.
//  - A film that is in the snapshot AND in the generation keeps its stored record (shows, ids, metadata) and takes its place in the snapshot order.
//  - A film new in the snapshot joins with its stored shows IMMEDIATELY only when its identity is trusted AND a stored confirmed show row for that identity exists in the generation. Otherwise it
//    appears with no shows and `scheduleKnown:false` (an unknown, not an empty availability fact) until the next EPG scan.
//  - Trusted identity: the caller supplies a verified TMDB id per Letterboxd id (a canonical Film fact, never the list page). A TMDB id claimed by more than one Letterboxd id in the composed list is a
//    collision and trusts neither (T5, trusted TMDB collisions).
//  - A film removed from the snapshot leaves the membership only. Its stored record, shows and rating stay in the generation; it is returned in `removed` with `catalogOnly:true` and is never deleted,
//    never marked watched or rated, and no reason is inferred (owner decision O3, T28).

const isObject=value=>!!value&&typeof value==='object'&&!Array.isArray(value);
// Availability facts belong to the pinned generation's stored show rows; a placeholder's or a metadata record's copy of them is never carried into a composed member.
const AVAILABILITY=['shows','availableUntil','showsProgrammeRunId','epgLastAiring','hotEnteredAt','scheduleKnown'];
const IDENTITY_FIELDS=['id','tmdbId','tmdbLink'];
const withoutAvailability=film=>isObject(film)?Object.fromEntries(Object.entries(film).filter(([key,value])=>!AVAILABILITY.includes(key)&&value!==undefined)):{};
const isEmptyValue=value=>value==null||value===''||(Array.isArray(value)&&value.length===0);
export const confirmedShows=film=>Array.isArray(film?.shows)?film.shows.filter(show=>isObject(show)&&Number.isFinite(Number(show.start))&&Number.isFinite(Number(show.end))):[];

// A sealed record with no TMDB id and no confirmed show row: the shape a member has when the sealed generation had no proof for it.
export const isPlaceholder=film=>isObject(film)&&film.tmdbId==null&&confirmedShows(film).length===0;

// snapshot: {version,snapshotId,lastSuccessAt,stale,ageMs,films:[{lid,title,year,url}]}.
// generation: {watchlist: doc|null (the pinned generation's `watchlist` part), programme: doc|null (films and catalogFilms with stored shows)}.
// identityByLid: Map|object lid -> verified tmdbId (string|number), only for ids the caller verified.
// -> {doc:{updatedAt,films,snapshot,removed}, joined:[lid], unknown:[lid]}
// enrichmentByLid: Map|object lid -> the canonical Film record the verified identity came from. A sealed placeholder (isPlaceholder) and a newly admitted member are identified the same way: the verified sole-owner TMDB id,
// the typed movie-link proof the client reads, missing/null/empty fields filled from the record (a known sealed fact wins, availability never comes from the record or the placeholder), shows only from stored confirmed rows.
export function composeWatchlist({snapshot,generation={},identityByLid={},enrichmentByLid={}}){
 const enrichment=lid=>enrichmentByLid instanceof Map?enrichmentByLid.get(lid):enrichmentByLid?.[lid];
 const lookup=lid=>identityByLid instanceof Map?identityByLid.get(lid):identityByLid?.[lid];
 const stored=new Map((generation.watchlist?.films||[]).filter(film=>film&&film.id!=null).map(film=>[String(film.id),film]));
 // Stored shows by TMDB id: the programme films and, as the second source, the catalog (Discovery-assigned) entries.
 const showsByTmdb=new Map();
 for(const film of [...(generation.programme?.films||[]),...(generation.programme?.catalogFilms||[])]){
  if(!isObject(film)||film.tmdbId==null)continue;
  const shows=confirmedShows(film);
  if(shows.length&&!showsByTmdb.has(String(film.tmdbId)))showsByTmdb.set(String(film.tmdbId),shows);
 }
 const members=snapshot.films;
 const memberIds=new Set(members.map(film=>film.lid));
 // A TMDB id claimed by more than one member (by the stored record or by the verified identity) is a collision.
 const claims=new Map();
 const claim=(lid,tmdbId)=>{if(tmdbId==null||tmdbId==='')return;const key=String(tmdbId);if(!claims.has(key))claims.set(key,new Set());claims.get(key).add(lid);};
 for(const film of members){claim(film.lid,lookup(film.lid));claim(film.lid,stored.get(film.lid)?.tmdbId);}
 const trusted=lid=>{const tmdbId=lookup(lid);if(tmdbId==null||tmdbId==='')return null;const owners=claims.get(String(tmdbId));return owners&&owners.size===1&&owners.has(lid)?String(tmdbId):null;};
 const joined=[],unknown=[];
 const films=members.map(member=>{
  const known=stored.get(member.lid);
  const tmdbId=trusted(member.lid);
  // A sealed record that carried no TMDB identity and no confirmed show is a placeholder: a later verified claim (sole owner of the id) upgrades it at read time, keeping its own id, title and url.
  if(known&&!isPlaceholder(known))return known;
  // A placeholder without proof stays unknown: its own stale availability (a leftover deadline or run pin) is never presented as a schedule.
  if(known&&!tmdbId){unknown.push(member.lid);return {...withoutAvailability(known),shows:[],scheduleKnown:false};}
  const shows=tmdbId?showsByTmdb.get(tmdbId):null;
  if(!tmdbId&&!known){unknown.push(member.lid);return {id:member.lid,title:member.title,...(member.year==null?{}:{year:member.year}),url:member.url,shows:[],scheduleKnown:false};}
  const own=known?withoutAvailability(known):{id:member.lid,title:member.title,...(member.year==null?{}:{year:member.year}),url:member.url};
  const rich=withoutAvailability(enrichment(member.lid));
  const merged={...own};
  for(const [key,value] of Object.entries(rich))if(!IDENTITY_FIELDS.includes(key)&&isEmptyValue(merged[key])&&!isEmptyValue(value))merged[key]=value;
  // The typed movie link is the existing proof the client reads (`trustedMovieTmdb`); it is emitted only from the verified sole-owner identity, never from an id or a title.
  const identified={...merged,tmdbId:Number.isSafeInteger(Number(tmdbId))?Number(tmdbId):tmdbId,tmdbLink:{status:'resolved',link:{type:'movie',id:String(tmdbId)}}};
  if(shows){joined.push(member.lid);return {...identified,shows:shows.map(show=>({...show}))};}
  unknown.push(member.lid);
  return {...identified,shows:[],scheduleKnown:false};
 });
 const removed=[...stored.values()].filter(film=>!memberIds.has(String(film.id))).map(film=>({...film,catalogOnly:true}));
 return {
  doc:{updatedAt:generation.watchlist?.updatedAt??null,films,snapshot:{version:snapshot.version,snapshotId:snapshot.snapshotId,lastSuccessAt:snapshot.lastSuccessAt,stale:!!snapshot.stale},removed},
  joined,unknown,
 };
}
