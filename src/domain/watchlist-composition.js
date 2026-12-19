// ADR 0186 decisions 6 and O3 (AIR-569). The read-time composition of the Watchlist document: the MEMBERSHIP and ORDER come from the current Watchlist snapshot, the show rows and every stored film field come
// from the pinned programme generation. Pure: no storage, no clock, no write; a GET that calls it never writes or repairs (ADR 0107). The Worker bundle wraps it as `WatchlistComposition`.
//
// Rules (each is a contract test):
//  - Membership is compared by Letterboxd id, never by count. A 1-for-1 replacement changes the composed list although the length is the same.
//  - A film that is in the snapshot AND in the generation keeps its stored record (shows, ids, metadata) and takes its place in the snapshot order.
//  - A film new in the snapshot joins with its stored shows IMMEDIATELY only when its identity is trusted AND a stored confirmed show row for that identity exists in the generation. Otherwise it
//    appears with no shows and `scheduleKnown:false` (an unknown, not an empty availability fact) until the next EPG scan.
//  - Trusted identity: the caller supplies a verified TMDB movie id per Letterboxd id, or `{scheme:'tmdb_tv',id}` for a TV Film (a canonical Film fact, never the list page). Movie and TV numbers are never compared. An id claimed by more than one Letterboxd id in the composed list is a
//    collision and trusts neither (T5, trusted TMDB collisions).
//  - A film removed from the snapshot leaves the membership only. Its stored record, shows and rating stay in the generation; it is returned in `removed` with `catalogOnly:true` and is never deleted,
//    never marked watched or rated, and no reason is inferred (owner decision O3, T28).

const isObject=value=>!!value&&typeof value==='object'&&!Array.isArray(value);
// Availability facts belong to the pinned generation's stored show rows; a placeholder's or a metadata record's copy of them is never carried into a composed member.
const AVAILABILITY=['shows','availableUntil','showsProgrammeRunId','epgLastAiring','hotEnteredAt','scheduleKnown'];
const IDENTITY_FIELDS=['id','tmdbId','tmdbTv','tmdbLink'];
const TYPED_ID=/^[1-9]\d{0,11}$/;
const trustedTv=film=>film?.tmdbLink?.status==='resolved'&&film.tmdbLink.link?.type==='tv'&&TYPED_ID.test(String(film.tmdbLink.link.id||''));
function identityOf(raw){
 if(raw&&typeof raw==='object'&&raw.scheme==='tmdb_tv'&&TYPED_ID.test(String(raw.id??'')))return {kind:'tv',id:String(raw.id),key:'tmdb_tv:'+raw.id};
 if(raw==null||raw==='')return null;
 return {kind:'movie',id:String(raw),key:'tmdb:'+raw};
}
const withoutAvailability=film=>isObject(film)?Object.fromEntries(Object.entries(film).filter(([key,value])=>!AVAILABILITY.includes(key)&&value!==undefined)):{};
const isEmptyValue=value=>value==null||value===''||(Array.isArray(value)&&value.length===0);
export const confirmedShows=film=>Array.isArray(film?.shows)?film.shows.filter(show=>isObject(show)&&Number.isFinite(Number(show.start))&&Number.isFinite(Number(show.end))):[];

// A sealed record with no TMDB id and no confirmed show row: the shape a member has when the sealed generation had no proof for it.
export const isPlaceholder=film=>isObject(film)&&film.tmdbId==null&&!trustedTv(film)&&confirmedShows(film).length===0;

// snapshot: {version,snapshotId,lastSuccessAt,stale,ageMs,films:[{lid,title,year,url}]}.
// generation: {watchlist: doc|null (the pinned generation's `watchlist` part), programme: doc|null (films and catalogFilms with stored shows)}.
// identityByLid: Map|object lid -> verified tmdbId (string|number) or `{scheme:'tmdb_tv',id}`, only for ids the caller verified.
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
 const claim=(lid,raw)=>{const ident=identityOf(raw);if(!ident)return;if(!claims.has(ident.key))claims.set(ident.key,new Set());claims.get(ident.key).add(lid);};
 for(const film of members){claim(film.lid,lookup(film.lid));claim(film.lid,stored.get(film.lid)?.tmdbId);if(trustedTv(stored.get(film.lid)))claim(film.lid,{scheme:'tmdb_tv',id:stored.get(film.lid).tmdbLink.link.id});}
 const trusted=lid=>{const ident=identityOf(lookup(lid));if(!ident)return null;const owners=claims.get(ident.key);return owners&&owners.size===1&&owners.has(lid)?ident:null;};
 const joined=[],unknown=[];
 const films=members.map(member=>{
  const known=stored.get(member.lid);
  const ident=trusted(member.lid);
  // A sealed record that carried no TMDB identity and no confirmed show is a placeholder: a later verified claim (sole owner of the id) upgrades it at read time, keeping its own id, title and url.
  if(known&&!isPlaceholder(known))return known;
  // A placeholder without proof stays unknown: its own stale availability (a leftover deadline or run pin) is never presented as a schedule.
  if(known&&!ident){unknown.push(member.lid);return {...withoutAvailability(known),shows:[],scheduleKnown:false};}
  const shows=ident?.kind==='movie'?showsByTmdb.get(ident.id):null;
  if(!ident&&!known){unknown.push(member.lid);return {id:member.lid,title:member.title,...(member.year==null?{}:{year:member.year}),url:member.url,shows:[],scheduleKnown:false};}
  const own=known?withoutAvailability(known):{id:member.lid,title:member.title,...(member.year==null?{}:{year:member.year}),url:member.url};
  const rich=withoutAvailability(enrichment(member.lid));
  const merged={...own};
  for(const [key,value] of Object.entries(rich))if(!IDENTITY_FIELDS.includes(key)&&isEmptyValue(merged[key])&&!isEmptyValue(value))merged[key]=value;
  // The typed link is the existing proof the client reads. A movie link is `trustedMovieTmdb`; a TV Film keeps tmdbId null and emits tmdbLink.type 'tv', never the TV number as a movie id.
  const identified=ident.kind==='tv'?{...merged,tmdbId:null,tmdbTv:ident.id,tmdbLink:{status:'resolved',link:{type:'tv',id:ident.id}}}:{...merged,tmdbId:Number.isSafeInteger(Number(ident.id))?Number(ident.id):ident.id,tmdbLink:{status:'resolved',link:{type:'movie',id:String(ident.id)}}};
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
