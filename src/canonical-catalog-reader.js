// AIR-374 P4 / ADR 0099 (Accepted), owner decisions 3 and 4 of 11 Nov 2026. The marker-gated, fail-closed D1 readers of the Film/Person catalog routes.
// This is the ONE module of the canonical read side the Worker bundles (build.mjs, scopedReplacing over film-person-authority.js): it imports only the marker
// reader, performs SELECTs only, never touches R2 and never writes. the fenced writers and the localization sources stay unbundled.
// - catalogReaderGate: legacy (the explicit local stand-in only; readAuthority refuses r2 and prepared, ADR 0162) -> mode 'existing' (today's runtime answers, byte-identical); open -> mode 'd1'; held, an unreadable or malformed
//   marker -> throws film_person_held / film_person_unavailable. It never answers "go back to R2" for held or unknown.
// - catalogTitlesFromD1 (slice 2, P4b): the provisional localized titles still used by admin dictionaries, ratings labels and enrichment, bounded SELECTs (chunks of one JSON id list), in the shape of
//   a titles.json row; catalogReaderStill re-checks the marker after any read, so a move between the gate and the answer (to open or held) is refused.
//   GET /api/programme and GET /api/watchlist no longer take their film title from it when the marker is open (AIR-937).
// - catalogSurfaceTitles / applySurfaceTitles (AIR-937): the current title of a programme member, a Watchlist slot and a Finds entry. At an open marker those routes paint it onto the film objects they already return.
// - applySurfaceTitles posterReader (AIR-816 D8a): the same identity slots, then the injected canonical poster reader. A proven Film takes film_metadata.poster (https://) or null; unproven leaves the stored poster. The Film page reuses catalogMetadataFromD1's resolved film.id instead of a second claim proof. No Letterboxd-cache or discovery_admission fallback.
// - catalogFilmFactsById (AIR-939): year and trusted movie claims addressed only by film.id, with no spelling lookup and no copy onto another id. The caller fences the marker.
// - catalogCanonicalFilmFromD1 (AIR-475): the film route's canonical fallback at `open` when Discovery holds no record: the typed TMDB claim, the redirect table, the
//   tmdb_retirement_decision ledger and the Film's own metadata, localization and credits; film_rated_admission (readAdmissions) only fills a missing title or year. The marker generation is read again after the reads, so a move mid-read is refused.
//   ADR 0262: `options.scheme==='tmdb_tv'` reads the TV namespace. The movie route stays movie-only.
import {notRemoved,removalAware} from './film-removal-sql.js';
import {replacedMovieSuccessor} from './film-former-ids.js';
import {CANONICAL_CAST_FACTS_SQL,CANONICAL_CAST_ROWS_SQL,canonicalCastFacts,canonicalCastSelection,CREDIT_SELECTION_SQL,PERSON_NAME_FACTS_SQL,PERSON_ORIGINAL_SQL,CREDIT_SELECTION_NAMELESS_SQL,PERSON_STORED_HOLDERS_SQL,fillCreditNames,personNameTablePresent,storedCreditSelection,database,failed,many,one,readAuthority,readBatch,readServedMarker,readSource} from './film-person-authority.js';
import {resolvePersonId} from './canonical-person-key.js';
import {declaredLanguage} from './localization-sources.js';
import {canonicalCreditName,dictionaryNameStatus} from './domain/canonical-person-read-model.js';
import {FILMOGRAPHY_MAX_LIMIT,readCanonicalPerson,readPersonFilmography} from './canonical-person-reader.js';

export const ADMISSION_READ_CHUNK=80;

// legacy (the explicit local stand-in only; r2 and prepared markers are refused, ADR 0162) keeps the existing runtime; open reads D1; held and every unreadable state throw.
export async function catalogReaderGate(env){
 const gate=await readAuthority(env);
 const source=readSource(gate);
 return {mode:source==='d1'?'d1':'existing',generation:gate.generation,state:gate.state};
}

// Frozen titles.json / people.json may be written only while the marker is not d1/open (or held / unreadable). Re-read at the write, not before an await.
export async function canonicalMirrorsWritable(env){
 try{if((await catalogReaderGate(env)).mode==='d1')return false;}
 catch{return false;}
 return !!database(env);
}

// Read only, no gate: the stored admission and retention rows for ids (chunked by 80, two reads per chunk).
export async function loadAdmissionRows(env,ids){
 const db=database(env);
 if(!db)throw failed('film_person_unavailable');
 const list=[...new Set(ids||[])];
 const out=new Map(list.map(id=>[id,{ratedAdmission:null,retention:null}]));
 for(let at=0;at<list.length;at+=ADMISSION_READ_CHUNK){
  const chunk=list.slice(at,at+ADMISSION_READ_CHUNK),marks=chunk.map(()=>'?').join(',');
  let admissions,retention;
  try{[admissions,retention]=await Promise.all([many(db,`SELECT film_id,tmdb,source_code,archive_sha256,title,year,receipt_key,receipt_film_key,verified_at FROM film_rated_admission WHERE film_id IN (${marks})`,chunk),many(db,`SELECT film_id,watchlist,observed_at FROM film_retention WHERE film_id IN (${marks})`,chunk)]);}
  catch(error){throw failed('admission_unavailable',error);}
  for(const row of admissions)out.get(row.film_id).ratedAdmission={tmdb:row.tmdb,sourceCode:row.source_code,archiveSha256:row.archive_sha256,title:row.title,year:row.year,receiptKey:row.receipt_key,receiptFilmKey:row.receipt_film_key,verifiedAt:row.verified_at};
  for(const row of retention)out.get(row.film_id).retention={watchlist:row.watchlist===1,observedAt:row.observed_at};
 }
 return out;
}

// The D1 reader for the bulk read model (AIR-372): D1 is the allowed source only while the marker is open; held fails closed, never R2.
export async function readAdmissions(env,ids){
 if(readSource(await readAuthority(env))!=='d1')throw failed('admission_not_authoritative');
 return loadAdmissionRows(env,ids);
}

const MOVIE_ID=/^[1-9]\d{0,11}$/;
// The rule of the admission writer over ALL claim rows of ONE typed id: any row that is not the single owner's own trusted, non-conflicting one holds the identity. Read by the film route and by the Admin live reader (ADR 0273).
export function typedClaimVerdict(rows){
 const isOwn=row=>Number(row.trusted)===1&&Number(row.conflicting)===0,owner=rows.find(isOwn)?.film_id??null;
 if(rows.some(row=>!(isOwn(row)&&row.film_id===owner)))return {state:'conflict',owner:null};
 return owner===null?{state:'absent',owner:null}:{state:'found',owner};
}
// The owner's retirement ledger (append-only): a retire of a movie id that no restore supersedes retires it, whatever Film row exists. Read by the film route and by POST /api/started.
const RETIREMENT_SQL="SELECT 1 AS hit FROM tmdb_retirement_decision r WHERE r.movie_id=? AND r.kind='retire' AND NOT EXISTS (SELECT 1 FROM tmdb_retirement_decision s WHERE s.supersedes_seq=r.seq) LIMIT 1";
// ADR 0057 (AIR-290): a retired movie claim is history, never a conflicting identity. The one notion for every reader that judges the claims a Film holds, as the Film resolver
// applies it: an untrusted (or conflicting) `tmdb` claim whose value the owner's ledger retires. An unretired doubtful claim stays a conflict. A trusted retired claim is not history
// here: it still names the Film's movie id, and the readers answer `retired` for it.
export function isRetiredHistoryClaim(claim,retired){
 return claim.scheme==='tmdb'&&!(Number(claim.trusted)===1&&Number(claim.conflicting)===0)&&retired.has(String(claim.value));
}
// The retired movie ids among the doubtful `tmdb` claims of `claims`. No statement at all when there is no doubtful claim.
export async function retiredHistoryValues(db,claims){
 const values=[...new Set(claims.filter(claim=>claim.scheme==='tmdb'&&!(Number(claim.trusted)===1&&Number(claim.conflicting)===0)).map(claim=>String(claim.value)))];
 return new Set(values.length?(await many(db,RETIRED_MOVIES_SQL,[JSON.stringify(values)])).map(row=>String(row.movie_id)):[]);
}
// AIR-475. The canonical Film behind one typed TMDB movie id, answered from D1 only: {state:'absent'|'retired'|'conflict'|'found',film?}. The film route calls it at `open`
// when Discovery holds no record: a retained Film (programme, watchlist, rated archive or none of them any more) is a Film because D1 holds it, never because Discovery or
// a rated-archive admission names it. Nothing is written or scanned: one typed id, one trusted claim, one Film, its metadata and credits. The rated-archive admission, when
// it exists, only fills the title and year the canonical rows leave empty. Called only when the marker is open; any other state throws before a statement.
// ADR 0262: `options.scheme==='tmdb_tv'` reads the TV namespace instead. Movie and TV numbers are never compared, and the movie retirement ledger is not applied to a TV id.
export async function catalogCanonicalFilmFromD1(env,tmdbId,options={}){
 const gate=await readAuthority(env);
 if(gate.state!=='open'){readSource(gate);throw failed('canonical_read_not_authoritative');}
 if(typeof tmdbId!=='string'||!MOVIE_ID.test(tmdbId))throw failed('canonical_read_invalid');
 const scheme=options?.scheme==='tmdb_tv'?'tmdb_tv':'tmdb';
 const db=database(env);
 let result;
 try{
  // The owner's retirement ledger (append-only): a retire of this movie id that no restore supersedes retires it, whatever Film row exists. A TV id is not a movie id.
  const retired=scheme==='tmdb'?await one(db,RETIREMENT_SQL,[tmdbId]):null;
  if(retired)result={state:'retired'};
  else{
   // ADR 0311: the claim read also answers whether the Film is removed (`live`), so no read is added.
   const rows=await removalAware(sql=>many(db,sql('SELECT film_id,trusted,conflicting,'+notRemoved('film_external_id.film_id')+' AS live FROM film_external_id WHERE scheme=? AND value=?'),[scheme,tmdbId]));
   // ALL claims of the typed id are read and judged by the shared rule.
   const {state,owner}=typedClaimVerdict(rows);
   // ADR 0305: an absent movie id that a Film replaced with its successor still opens that Film.
   const successor=state==='absent'&&scheme==='tmdb'&&!options?.replaced?await replacedMovieSuccessor((sql,params)=>many(db,sql,params),tmdbId):null;
   if(successor)return catalogCanonicalFilmFromD1(env,successor,{...options,replaced:true});
   // `removed` is its own verdict, never `absent`: an absent answer can lead to an admission.
   if(state==='found'&&rows.some(row=>row.film_id===owner&&Number(row.live)===0))result={state:'removed'};
   else if(state!=='found')result={state};
   else if(await one(db,'SELECT 1 AS hit FROM film_redirect WHERE from_id=? LIMIT 1',[owner]))result={state:'retired'};
   else result=await canonicalFilmPage(env,db,owner,tmdbId,options,scheme);
  }
 }catch(error){
  if(error?.code)throw error;
  throw failed('canonical_read_unavailable',error);
 }
 const again=await readServedMarker(env);
 if(again.state!=='open'||again.generation!==gate.generation)throw failed('film_person_generation_moved');
 return result;
}

// AIR-656: a bounded, ordered display read. Past the cap the page is honestly partial (creditsPartial), never refused: cast size must not make a whole Film unavailable.
const CREDIT_READ_CAP=200;// per role: a large director range never hides every actor
const PAGE_FILM_SQL=`SELECT f.canonical_identity AS canonical_identity,f.original_title AS original_title,m.year AS year,m.runtime AS runtime,m.poster AS poster,m.url AS url,m.genres_json AS genres_json,m.synopsis AS synopsis,(SELECT d.value FROM film_dimension d WHERE d.film_id=f.id AND d.dimension='localization' AND d.status IN ('provisional','reviewed') AND d.value IS NOT NULL AND d.value<>'' ORDER BY CASE d.status WHEN 'reviewed' THEN 0 ELSE 1 END LIMIT 1) AS title FROM film f LEFT JOIN film_metadata m ON m.film_id=f.id WHERE f.id=?`;
// The credit selection is the shared bounded one (film-person-authority.js): per-role indexed probes, no sort of the whole stored cast.
const PAGE_CREDIT_SQL=CREDIT_SELECTION_SQL;
const PAGE_STORED_CREDIT_SQL=storedCreditSelection(CREDIT_SELECTION_NAMELESS_SQL)+' ORDER BY c.rank,c.ordinal,c.person_id';
// The full catalog entry of one owner Film (the shape of a Discovery film payload, no shows: the Worker adds shows only from the pinned EPG generation).
async function canonicalFilmPage(env,db,owner,tmdbId,options={},scheme='tmdb'){
 const identity=(scheme==='tmdb_tv'?'tmdb_tv:':'tmdb:')+tmdbId;
 const row=await one(db,PAGE_FILM_SQL,[owner]);
 // A claim without its Film row cannot be: the foreign key forbids it. If it is read, the store is inconsistent, not absent.
 if(!row)throw failed('canonical_read_unavailable');
 // A Film that records another canonical identity than the trusted claim it was found by is a disagreement, never silently served.
 if(row.canonical_identity!=null&&row.canonical_identity!==identity)return {state:'conflict'};
 const admission=scheme==='tmdb'?(await readAdmissions(env,[owner])).get(owner)?.ratedAdmission??null:null;
 if(admission&&String(admission.tmdb)!==tmdbId)throw failed('canonical_read_unavailable');
 const personMark=()=>one(db,'SELECT mode,generation FROM canonical_person_authority WHERE id=1');
 let personBefore;
 try{personBefore=await personMark();}catch(error){throw failed('canonical_read_unavailable',error);}
 const canonicalPerson=personBefore?.mode==='canonical';
 // ADR 0334: with the stored names the selection carries no facts; a second read derives only the Persons without a row.
 const bound=[owner,CREDIT_READ_CAP+1,owner,CREDIT_READ_CAP+1];
 let read;
 if(await personNameTablePresent(db)){
  const complete=await fillCreditNames((sql,params)=>many(db,sql,params),await many(db,PAGE_STORED_CREDIT_SQL,bound));
  if(complete.moved)throw failed('canonical_read_unavailable');
  read=complete.rows;
 }else read=await many(db,PAGE_CREDIT_SQL,bound);
 const credits=[];let creditsPartial=false;
 for(const role of ['director','actor']){
  const rows=read.filter(item=>item.role===role);
  if(rows.length>CREDIT_READ_CAP||rows.some(item=>Number(item.probe_full)===1))creditsPartial=true;
  for(const item of rows.slice(0,CREDIT_READ_CAP)){let name;try{name=canonicalCreditName(item,declaredLanguage).name;}catch{throw failed('canonical_read_unavailable');}credits.push({...item,name});}
 }
 let genres=[];
 try{const parsed=JSON.parse(row.genres_json||'[]');if(Array.isArray(parsed))genres=parsed.filter(genre=>typeof genre==='string'&&genre);}catch{throw failed('canonical_read_unavailable');}
 const text=value=>typeof value==='string'&&value?value:null,integer=value=>Number.isInteger(value)?value:null;
 // A stored person without a usable name (no localized value, no same-Person name alias) is omitted and counted (creditsUnnamed), never silently; the order is the stored ordinal.
 const people=role=>credits.filter(item=>item.role===role&&text(item.name)).map(item=>{const person={id:String(item.role_id),name:item.name};if(canonicalPerson)person.holder=String(item.person_id);return person;});
 const creditsUnnamed=credits.filter(item=>!text(item.name)).length;
 let personAfter;
 try{personAfter=await personMark();}catch(error){throw failed('canonical_read_unavailable',error);}
 if((personBefore?.mode??null)!==(personAfter?.mode??null)||(personBefore?.generation??null)!==(personAfter?.generation??null))throw failed('canonical_read_unavailable');
 const personReader=personBefore&&(personBefore.mode==='legacy'||personBefore.mode==='canonical')?{mode:personBefore.mode,generation:personBefore.generation}:{state:'unavailable'};
 const original=text(row.original_title);
 return {state:'found',...(options?.synopsis===true?{owner}:{}),film:{id:scheme==='tmdb_tv'?'tmdb_tv_'+tmdbId:'tmdb_'+tmdbId,tmdbId:scheme==='tmdb_tv'?null:tmdbId,...(scheme==='tmdb_tv'?{tmdbTv:tmdbId}:{}),canonicalIdentity:identity,title:text(row.title)??text(admission?.title)??original,original,year:integer(row.year)??integer(admission?.year),runtime:integer(row.runtime),genres,poster:text(row.poster),url:typeof row.url==='string'&&row.url.startsWith('https://')?row.url:null,directors:people('director'),actors:people('actor'),shows:[],personReader,...(options?.synopsis===true&&text(row.synopsis)?{synopsis:text(row.synopsis)}:{}),...(creditsPartial?{creditsPartial:true}:{}),...(creditsUnnamed?{creditsUnnamed}:{})}};
}

// AIR-866. Members are decided independently, each with its own unchanged reads in its own order; the reads that different members issue at the same step share one D1 round trip.
// Read-only statements only. A statement group that was one batch for its caller is never split, and a failed shared batch is replayed per caller, so one member's fault stays its own.
const MEMBER_BATCH_STATEMENTS=50;
export function memberReadBatcher(env){
 const db=database(env);
 if(!db||typeof db.batch!=='function'||typeof db.prepare!=='function')return env;
 let queue=[],scheduled=false;
 const statement=([sql,params])=>db.prepare(sql).bind(...params);
 const alone=async item=>{
  try{item.resolve(item.specs.length===1?[await statement(item.specs[0]).all()]:await db.batch(item.specs.map(statement)));}
  catch(error){item.reject(error);}
 };
 const send=async items=>{
  const specs=items.flatMap(item=>item.specs);
  let answers=null;
  if(specs.length>1){try{answers=await db.batch(specs.map(statement));}catch{answers=null;}}
  if(!Array.isArray(answers)||answers.length!==specs.length){for(const item of items)await alone(item);return;}
  let at=0;for(const item of items)item.resolve(answers.slice(at,at+=item.specs.length));
 };
 // One batch at a time: many members never become many concurrent D1 requests.
 const flush=async()=>{
  while(queue.length){
   const items=[];let size=0;
   while(queue.length&&(!items.length||size+queue[0].specs.length<=MEMBER_BATCH_STATEMENTS)){size+=queue[0].specs.length;items.push(queue.shift());}
   await send(items);
  }
  scheduled=false;
 };
 // A macrotask, so that every member has issued the statement of its current step before the batch is formed.
 const read=specs=>new Promise((resolve,reject)=>{queue.push({specs,resolve,reject});if(!scheduled){scheduled=true;setTimeout(flush,0);}});
 const prepare=(sql,params=[])=>({spec:[sql,params],bind:(...values)=>prepare(sql,values),
  all:async()=>(await read([[sql,params]]))[0],first:async()=>(await read([[sql,params]]))[0]?.results?.[0]??null});
 return {...env,DB:{prepare:sql=>prepare(sql),batch:statements=>read(statements.map(item=>item.spec))}};
}

// AIR-697. The single authoritative owner decision for the Watchlist members whose identity is being established (a stored placeholder or a newly admitted member). Each requested Letterboxd id is decided by the verified
// identity bridge (one trusted, non-conflicting owner of that id, not a redirect source, unique claims); the bridge's movie id, or its TV id when the Film has no movie claim, is then read with the SAME read as the permanent catalog Film (retirement ledger for a movie, redirects,
// canonical identity, one trusted owner) with the stored synopsis added for this projection only, and the page's actual owner must equal the bridge's owner. The thin metadata read is NOT used: it may fall back to a
// direct Film row. A structural verdict (`absent`, `retired`, `conflict`, `no_claim`) and a temporary failure (`unavailable`, including a moved generation or an owner that moved between the reads) are different answers;
// only `found` is proof. The cost is about 26 statements per affected member and there is no cap; members run concurrently and share round trips (AIR-866), so the round trips follow the steps of one member, not the number of members. A TV Film is found with `tmdbId:null` and `tmdbTv`; the TV number is never written into the movie claim.
// -> Map lid -> {state:'found',tmdbId,tmdbTv?,filmId,film}|{state:'absent'|'retired'|'conflict'|'unavailable'|'no_claim'}
export async function catalogMemberProjectionsFromD1(env,lids,gate,thinRecords=null){
 const out=new Map();
 const wanted=[...new Set((lids||[]).map(String).filter(Boolean))];
 if(!wanted.length)return out;
 const decided=new Map(),shared=memberReadBatcher(env);
 const decide=async lid=>{
  // The requested id's own ownership decision: the verified identity bridge (one trusted, non-conflicting owner of THIS Letterboxd id, not a redirect source, its tmdb, tmdb_tv and letterboxd claims unique across all Films).
  // The thin metadata read is never identity proof: it may fall back to a direct Film row of the same name.
  let bridge;
  try{bridge=await catalogFilmIdentityBridge(shared,lid);}catch{return {state:'unavailable'};}
  if(bridge.state!=='ok')return {state:bridge.state};
  if(bridge.lid!==lid)return {state:'no_claim'};
  const movie=bridge.tmdb==null?null:String(bridge.tmdb),tv=bridge.tmdbTv==null?null:String(bridge.tmdbTv);
  // A trusted movie claim and a trusted TV claim on one Film are two identities. A TV-only Film is found by tmdb_tv, never by writing that number into tmdb.
  if(movie&&tv)return {state:'conflict'};
  if(!movie&&!tv)return {state:'no_claim'};
  const scheme=movie?'tmdb':'tmdb_tv',typedId=movie||tv,key=scheme+':'+typedId;
  if(!decided.has(key))decided.set(key,(async()=>{
   try{const page=await catalogCanonicalFilmFromD1(shared,typedId,{synopsis:true,scheme});return page?.state==='found'?{state:'found',owner:page.owner,film:page.film}:{state:page?.state||'unavailable'};}
   catch{return {state:'unavailable'};}
  })());
  const verdict=await decided.get(key);
  // The page's actual owner must be the bridge's owner: if ownership moved between the two reads the composite is refused, never mixed.
  if(verdict.state==='found'&&verdict.owner!==bridge.filmId)return {state:'unavailable'};
  return verdict.state==='found'?{state:'found',tmdbId:movie,tmdbTv:tv,film:verdict.film,filmId:bridge.filmId}:{state:verdict.state};
 };
 const answers=await Promise.all(wanted.map(decide));
 wanted.forEach((lid,index)=>out.set(lid,answers[index]));
 return out;
}

// AIR-475. The verified identity bridge behind the film history: one stored spelling of a Film (a Letterboxd lid or tmdb_<n>) -> the storage ids its predictions can lie under.
// Only D1 identity claims decide: the typed claim must be the one owner's trusted, non-conflicting row, the owner must not be a redirect source, and its own tmdb and letterboxd
// claims must be one trusted value each with no other Film claiming that value in any form. Never a title, a year or a slug. A `film_alias` of kind `letterboxd_short_code` is
// navigation, display or source evidence, never this proof (ADR 0241 decision 10). Called only when the marker is open (the
// caller reads the gate); another state throws before a statement. {state:'ok',filmId,tmdb,lid}|{state:'absent'|'conflict'|'retired'}.
const LID=/^[A-Za-z0-9_-]{1,80}$/;
// ADR 0311: `presentation` is set by a caller that shows or acts for the owner; it answers `removed` for a removed Film. The identity writers call without it.
export async function catalogFilmIdentityBridge(env,id,{presentation=false}={}){
 const gate=await readAuthority(env);
 if(gate.state!=='open'){readSource(gate);throw failed('canonical_read_not_authoritative');}
 const tmdb=typeof id==='string'?/^tmdb_([1-9]\d{0,11})$/.exec(id):null;
 if(typeof id!=='string'||!(tmdb||LID.test(id)))throw failed('canonical_read_invalid');
 const scheme=tmdb?'tmdb':'letterboxd',value=tmdb?tmdb[1]:id,db=database(env);
 let found;
 try{
  const isOwn=row=>Number(row.trusted)===1&&Number(row.conflicting)===0;
  const claims=presentation
   ?await removalAware(sql=>many(db,sql('SELECT film_id,trusted,conflicting,'+notRemoved('film_external_id.film_id')+' AS live FROM film_external_id WHERE scheme=? AND value=?'),[scheme,value]))
   :await many(db,'SELECT film_id,trusted,conflicting FROM film_external_id WHERE scheme=? AND value=?',[scheme,value]);
  const owner=claims.find(isOwn)?.film_id??null;
  if(claims.some(row=>!(isOwn(row)&&row.film_id===owner)))found={state:'conflict'};
  else if(owner===null)found={state:'absent'};
  else if(claims.some(row=>Number(row.live)===0&&row.live!==undefined))found={state:'removed'};
  else if(await one(db,'SELECT 1 AS hit FROM film_redirect WHERE from_id=? LIMIT 1',[owner]))found={state:'retired'};
  else{
   const held=await many(db,"SELECT scheme,value,trusted,conflicting FROM film_external_id WHERE film_id=? AND scheme IN ('tmdb','tmdb_tv','letterboxd')",[owner]);
   const retired=await retiredHistoryValues(db,held),own=held.filter(row=>!isRetiredHistoryClaim(row,retired));
   const trusted=name=>own.filter(row=>row.scheme===name&&isOwn(row)).map(row=>String(row.value));
   const tmdbIds=trusted('tmdb'),tvIds=trusted('tmdb_tv'),lids=trusted('letterboxd');
   // Any claim of the Film that is not its one trusted value of the scheme (an untrusted or conflicting row, a second trusted value) holds the bridge.
   if(own.some(row=>!isOwn(row))||tmdbIds.length>1||tvIds.length>1||lids.length>1)found={state:'conflict'};
   else{
    const other=lids.length||tmdbIds.length||tvIds.length?await many(db,"SELECT film_id,scheme,value,trusted,conflicting FROM film_external_id WHERE (scheme='tmdb' AND value=?) OR (scheme='tmdb_tv' AND value=?) OR (scheme='letterboxd' AND value=?)",[tmdbIds[0]??'',tvIds[0]??'',lids[0]??'']):[];
    if(other.some(row=>row.film_id!==owner||!isOwn(row)))found={state:'conflict'};
    else found={state:'ok',filmId:owner,tmdb:tmdbIds[0]??null,tmdbTv:tvIds[0]??null,lid:lids[0]&&LID.test(lids[0])?lids[0]:null};
   }
  }
 }catch(error){
  if(error?.code)throw error;
  throw failed('canonical_read_unavailable',error);
 }
 const again=await readServedMarker(env);
 if(again.state!=='open'||again.generation!==gate.generation)throw failed('film_person_generation_moved');
 return found;
}

// «Начал просмотр»: every spelling of the Films behind the given ids. `ids` are storage ids (Letterboxd id, `tmdb_<n>`), `tmdb_tv:<n>` or `film:` ids; a redirected
// `film:` id is followed to its survivor. Only trusted, non-conflicting claims with one owner name a Film. -> Map<given id,{filmId,ids:[film id, Letterboxd ids, tmdb_<n>]}>; an unproven id is
// absent. Reads only, a fixed number of statements; a mark itself is still decided by `catalogStartedFilm` on its storage id.
const SPELLING_OWNERS_SQL="SELECT film_id,scheme,value FROM film_external_id WHERE trusted=1 AND conflicting=0 AND ((scheme='letterboxd' AND value IN (SELECT value FROM json_each(?))) OR (scheme='tmdb' AND value IN (SELECT value FROM json_each(?))) OR (scheme='tmdb_tv' AND value IN (SELECT value FROM json_each(?))))";
const SPELLING_REDIRECT_SQL='SELECT from_id,to_film_id FROM film_redirect WHERE from_id IN (SELECT value FROM json_each(?))';
const SPELLING_CLAIMS_SQL="SELECT film_id,scheme,value,"+notRemoved('film_external_id.film_id')+" AS live FROM film_external_id WHERE trusted=1 AND conflicting=0 AND scheme IN ('letterboxd','tmdb') AND film_id IN (SELECT value FROM json_each(?)) ORDER BY film_id,scheme,value";
export async function startedFilmSpellings(env,ids){
 const db=database(env),list=[...new Set(ids)].filter(id=>typeof id==='string'),out=new Map();
 if(!db||!list.length)return out;
 const films=[],lids=[],tmdb=[],tv=[];
 for(const id of list){
  if(id.startsWith('film:'))films.push(id);
  else if(id.startsWith('tmdb_tv:'))tv.push(id.slice(8));
  else if(/^tmdb_[1-9]\d{0,11}$/.test(id))tmdb.push(id.slice(5));
  else if(LID.test(id))lids.push(id);
 }
 const owners=new Map(),own=(key,film)=>owners.set(key,(owners.get(key)||new Set()).add(film));
 if(lids.length||tmdb.length||tv.length)for(const row of await many(db,SPELLING_OWNERS_SQL,[JSON.stringify(lids),JSON.stringify(tmdb),JSON.stringify(tv)]))own((row.scheme==='tmdb'?'tmdb_':row.scheme==='tmdb_tv'?'tmdb_tv:':'')+row.value,String(row.film_id));
 if(films.length){
  const moved=new Map((await many(db,SPELLING_REDIRECT_SQL,[JSON.stringify(films)])).map(row=>[row.from_id,row.to_film_id]));
  for(const id of films)own(id,moved.get(id)||id);
 }
 const wanted=[...new Set([...owners.values()].filter(set=>set.size===1).map(set=>[...set][0]))];
 if(!wanted.length)return out;
 const claims=new Map(),removed=new Set();
 for(const row of await removalAware(sql=>many(db,sql(SPELLING_CLAIMS_SQL),[JSON.stringify(wanted)]))){
  if(Number(row.live)===0)removed.add(row.film_id);
  if(!claims.has(row.film_id))claims.set(row.film_id,[]);
  claims.get(row.film_id).push(row.scheme==='tmdb'?'tmdb_'+row.value:String(row.value));
 }
 for(const [id,set] of owners){
  const filmId=set.size===1?[...set][0]:null;
  if(filmId&&claims.has(filmId))out.set(id,{filmId,ids:[filmId,...claims.get(filmId)],...(removed.has(filmId)?{removed:true}:{})});
 }
 return out;
}

// AIR-721. The Films that stored events refer to, and their CURRENT display title (GET /api/events presentation). Presentation only: nothing is written and the stored event is never changed.
// A reference is {scheme:'tmdb'|'letterboxd',value,tmdb?}; the Film it names is the ONE owner of that trusted, non-conflicting external claim (never a title, a year or a slug, and a bare movie id is no proof by
// itself). The owner must then pass the bulk identity proof (catalogFilmIdentityProofs: not a redirect source, no conflicting or contested claim, no active retirement, canonical_identity agreeing) and carry the SAME
// claim as the reference; a Letterboxd reference that also states a TMDB id must agree with the owner's movie claim. The TITLE is not chosen here: it comes from the injected `titleReader(filmIds)`, the shared canonical
// display-title responsibility (`displayTitles` of the canonical read model module: current owner evidence, owner_conflict as a typed outcome with no lower tier chosen, then the shared localization policy), asked in chunks of
// EVENT_FILM_CHUNK Films. A Film whose resolution has no value or is an owner conflict has no title (the caller keeps the stored text). Returns Map<eventFilmKey,title>; a reference that is unknown, ambiguous,
// conflicting, retired, redirected or without a resolved title is absent. There is no cap on the references of a page: they are deduplicated by their full key and read in chunks, a fixed number of statements per chunk
// (no per-Film statement). Called at `open` only: any other marker state throws before a statement; a generation that moved during the reads is refused.
export const EVENT_FILM_CHUNK=80;
// The answer key of one reference: scheme, value and the movie id the reference itself states (letterboxd only, '' when it states none).
export const eventFilmKey=(scheme,value,hint='')=>scheme+':'+value+':'+(hint||'');
const EVENT_OWNERS_SQL="SELECT json_extract(j.value,'$[0]') AS scheme,json_extract(j.value,'$[1]') AS value,e.film_id AS film_id FROM json_each(?) j INNER JOIN film_external_id e ON e.scheme=json_extract(j.value,'$[0]') AND e.value=json_extract(j.value,'$[1]') AND e.trusted=1 AND e.conflicting=0";
const EVENT_ORIGINAL_SQL="SELECT id AS id,original_title AS original_title FROM film WHERE id IN (SELECT value FROM json_each(?))";
const EVENT_YEAR_SQL="SELECT film_id AS id,year AS year FROM film_metadata WHERE film_id IN (SELECT value FROM json_each(?))";
// One trusted owner of each claim, then the bulk identity proof. A reference is proven only when that proof is ok and the claim (and a stated movie id) is the owner's own. No title is chosen here.
async function provenClaimFilms(env,wanted){
 const gate=await readAuthority(env);
 if(gate.state!=='open'){readSource(gate);throw failed('canonical_read_not_authoritative');}
 const db=database(env);
 if(!db)throw failed('film_person_unavailable');
 const claims=new Map(),owners=new Map();
 for(const item of wanted.values())claims.set(item.scheme+':'+item.value,[item.scheme,item.value]);
 const pairs=[...claims.values()];
 try{
  for(let at=0;at<pairs.length;at+=EVENT_FILM_CHUNK){
   for(const row of await many(db,EVENT_OWNERS_SQL,[JSON.stringify(pairs.slice(at,at+EVENT_FILM_CHUNK))])){
    const key=row.scheme+':'+row.value,set=owners.get(key)||new Set();set.add(String(row.film_id));owners.set(key,set);
   }
  }
 }catch(error){throw failed('canonical_read_unavailable',error);}
 const single=new Map();
 for(const [key,set] of owners)if(set.size===1)single.set(key,[...set][0]);
 const proven=new Map();
 if(!single.size)return {gate,proven};
 const proofs=await catalogFilmIdentityProofs(env,[...new Set(single.values())]);
 for(const [key,item] of wanted){
  const film=single.get(item.scheme+':'+item.value),proof=film&&proofs.get(film);
  if(!proof||proof.state!=='ok')continue;
  if(item.scheme==='tmdb'?proof.tmdb!==item.value:proof.lid!==item.value)continue;
  // A stated movie id the Film itself holds as retired history (Letterboxd keeps showing it) is not a disagreement.
  if(item.hint!==''&&proof.tmdb!==item.hint&&!proof.retiredTmdb?.includes(item.hint))continue;
  proven.set(key,film);
 }
 return {gate,proven};
}
export async function catalogEventFilmTitles(env,refs,titleReader,{years=false}={}){
 if(typeof titleReader!=='function')throw failed('canonical_read_invalid');
 const out=new Map(),wanted=new Map();
 out.states=new Map();
 out.fallbacks=new Map();
 out.years=new Map();
 for(const ref of Array.isArray(refs)?refs:[]){
  const scheme=ref?.scheme,value=ref?.value==null?'':String(ref.value);
  if(scheme==='tmdb'?!/^[1-9]\d{0,11}$/.test(value):scheme==='letterboxd'?!LID.test(value)||value.startsWith('tmdb_'):true)continue;
  const hint=scheme==='letterboxd'&&ref.tmdb!=null?String(ref.tmdb):'';
  wanted.set(eventFilmKey(scheme,value,hint),{scheme,value,hint});
 }
 if(!wanted.size)return out;
 const {gate,proven}=await provenClaimFilms(env,wanted);
 if(!proven.size)return out;
 out.films=proven;
 const films=[...new Set(proven.values())],names=new Map(),missing=[];
 for(let at=0;at<films.length;at+=EVENT_FILM_CHUNK){
  const answer=await titleReader(films.slice(at,at+EVENT_FILM_CHUNK));
  const titles=answer?.titles instanceof Map?answer.titles:null;
  if(!titles)throw failed('canonical_read_invalid');
  for(const film of films.slice(at,at+EVENT_FILM_CHUNK)){
   const resolved=titles.get(film),value=typeof resolved?.value==='string'?resolved.value.trim():'';
   if(resolved?.tier==='owner_conflict')out.states.set(film,'title_conflict');
   else if(value)names.set(film,value);
   else{out.states.set(film,'title_missing');missing.push(film);}
  }
 }
 // The original title is the caller's labelled fallback for title_missing only. It is not a title, and a stored historical string is not evidence of this tier.
 const originals=new Map();
 if(missing.length){
  const db=database(env);
  if(!db)throw failed('film_person_unavailable');
  try{
   for(let at=0;at<missing.length;at+=EVENT_FILM_CHUNK){
    for(const row of await many(db,EVENT_ORIGINAL_SQL,[JSON.stringify(missing.slice(at,at+EVENT_FILM_CHUNK))])){
     const value=typeof row.original_title==='string'?row.original_title.trim():'';
     if(value)originals.set(String(row.id),value);
    }
   }
  }catch(error){throw failed('canonical_read_unavailable',error);}
 }
 // AIR-951: a Ratings event written before the Film had metadata stores no year; the caller asks for the stored one.
 const stored=new Map();
 if(years){
  const db=database(env);
  if(db)try{
   for(let at=0;at<films.length;at+=EVENT_FILM_CHUNK)for(const row of await many(db,EVENT_YEAR_SQL,[JSON.stringify(films.slice(at,at+EVENT_FILM_CHUNK))]))if(Number.isInteger(row.year))stored.set(String(row.id),row.year);
  }catch{}
 }
 for(const [key,film] of proven){
  if(stored.has(film))out.years.set(key,stored.get(film));
  const name=names.get(film);
  if(name)out.set(key,name);
  else if(out.states.get(film)==='title_conflict')out.states.set(key,'title_conflict');
  else if(out.states.get(film)==='title_missing'){
   out.states.set(key,'title_missing');
   const value=originals.get(film);
   if(value)out.fallbacks.set(key,{value,label:'original_title'});
  }
 }
 await catalogReaderStill(env,{state:gate.state,generation:gate.generation});
 return out;
}
// AIR-937 (ADR 0243 §2, §9, §10). Current-title read for programme, Watchlist and Finds slots. At an open marker the three routes paint the result
// through applySurfaceTitles. An item is {key?, id, tmdbId?}.
// A title, a year or a slug is not an identity. The Film is the one provenClaimFilms accepts. Titles come from the injected titleReader (displayTitles),
// asked in chunks of EVENT_FILM_CHUNK and grouped by that film.id, so one Film is read once. The display state is the detail route's: resolved;
// title_conflict with its candidates and no lower tier; title_missing with no invented value (a labelled original title is the caller's choice, not this
// reader's); unavailable when the reader fails (no guessed title); unproven when the identity is not one Film. A supplied id or tmdbId that is not a typed
// identity is unproven too: it is not dropped, and it is not replaced by the other field. A generation move is refused. Nothing is written, no permalink is
// emitted, and the input items are not mutated.
export async function catalogSurfaceTitles(env,items,titleReader){
 if(typeof titleReader!=='function')throw failed('canonical_read_invalid');
 const slots=[],wanted=new Map(),seen=new Set();
 for(const item of Array.isArray(items)?items:[]){
  if(!item||typeof item!=='object')continue;
  const key=item.key==null?(item.id==null?'':String(item.id)):String(item.key);
  if(!key||seen.has(key))continue;
  seen.add(key);
  const claim=surfaceClaim(item);
  slots.push({key,claim});
  if(claim)wanted.set(eventFilmKey(claim.scheme,claim.value,claim.hint),claim);
 }
 const out=new Map();
 if(!slots.length)return out;
 if(!wanted.size){for(const slot of slots)out.set(slot.key,unprovenSlot());return out;}
 const {gate,proven}=await provenClaimFilms(env,wanted);
 const byFilm=new Map();
 for(const slot of slots){
  const film=slot.claim?proven.get(eventFilmKey(slot.claim.scheme,slot.claim.value,slot.claim.hint)):null;
  if(!film){out.set(slot.key,unprovenSlot());continue;}
  if(!byFilm.has(film))byFilm.set(film,[]);
  byFilm.get(film).push(slot.key);
 }
 const displays=new Map(),films=[...byFilm.keys()];
 for(let at=0;at<films.length;at+=EVENT_FILM_CHUNK){
  const chunk=films.slice(at,at+EVENT_FILM_CHUNK);
  let answer;
  try{answer=await titleReader(chunk);}
  catch(error){
   if(error?.code==='film_person_generation_moved'||error?.code==='canonical_read_not_authoritative'||error?.code==='film_person_held')throw error;
   const code=typeof error?.code==='string'&&/^[a-z][a-z0-9_]{1,63}$/.test(error.code)?error.code:'title_unavailable';
   for(const id of chunk)displays.set(id,{state:'unavailable',title:null,reason:code});
   continue;
  }
  const titles=answer?.titles instanceof Map?answer.titles:null;
  if(!titles)throw failed('canonical_read_invalid');
  for(const id of chunk)displays.set(id,surfaceDisplay(titles.get(id)));
 }
 for(const [film,keys] of byFilm)for(const key of keys)out.set(key,{filmId:film,display:copyDisplay(displays.get(film)||{state:'title_missing',title:null})});
 await catalogReaderStill(env,{state:gate.state,generation:gate.generation});
 return out;
}
function unprovenSlot(){return {filmId:null,display:{state:'unproven',title:null}};}
// '' is absence (null, omitted or ''), a movie id is a usable hint, and null means a value was supplied and is not a movie id. Absence is not trimmed or coerced out of a bad value.
function statedMovie(value){
 if(value==null||value==='')return '';
 const text=typeof value==='number'?Number.isSafeInteger(value)?String(value):null:typeof value==='string'?value:null;
 return text!=null&&MOVIE_ID.test(text)?text:null;
}
// Programme and Watchlist members are Letterboxd ids; tmdbId on them is null, omitted or '' when the member has no movie id, and a number or a decimal string when it does.
// A Finds entry from catalogAvailable carries id (the catalog record id, normally tmdb_<n>) and tmdbId as that movie's decimal string. A tmdb_ prefix that is not exactly
// tmdb_<movie id> is a malformed typed document id and lends nothing, including the tmdbId beside it. No document id at all, with a valid tmdbId, is the one standalone TMDB claim.
function surfaceClaim(item){
 const movie=statedMovie(item.tmdbId);
 if(movie===null)return null;
 const id=item.id;
 if(id==null||id==='')return movie?{scheme:'tmdb',value:movie,hint:''}:null;
 if(typeof id!=='string')return null;
 if(id.startsWith('tmdb_')){
  const from=/^tmdb_([1-9]\d{0,11})$/.exec(id);
  if(!from||(movie&&movie!==from[1]))return null;
  return {scheme:'tmdb',value:from[1],hint:''};
 }
 if(LID.test(id))return {scheme:'letterboxd',value:id,hint:movie};
 return null;
}
function surfaceDisplay(resolved){
 if(resolved&&resolved.tier==='owner_conflict')return {state:'title_conflict',title:null,conflict:{candidates:(resolved.ownerConflict||[]).map(item=>({value:item.value}))}};
 if(resolved&&typeof resolved.value==='string'&&resolved.value.trim())return {state:'resolved',title:{value:resolved.value.trim(),tier:resolved.tier,source:resolved.source??null}};
 return {state:'title_missing',title:null};
}
function copyDisplay(display){
 const out={state:display.state,title:display.title?{value:display.title.value,tier:display.title.tier,source:display.title.source??null}:null};
 if(display.reason)out.reason=display.reason;
 if(display.conflict)out.conflict={candidates:display.conflict.candidates.map(item=>({value:item.value}))};
 return out;
}
// AIR-937 cutover. Paints catalogSurfaceTitles onto the film objects a route already returns. resolved copies the canonical value.
// title_conflict keeps the candidates and chooses none. title_missing leaves original on the film and does not copy it into title
// (the page labels it). unavailable clears the title. A displaced document title stays in aliases so the member remains searchable. unproven leaves the stored document title. Shows, people, plot and every other field stay.
// AIR-816: optional posterReader(filmIds) returns the Map from readCanonicalPosters. Proven Films reuse the title identity pass (no second claim proof). Unproven leaves the stored poster.
// AIR-1122: optional aliasReader(filmIds) returns Map(filmId -> the owner's title variants); a proven Film gets them in `aliases`, so the page's title search finds it. An unreadable answer adds none.
export async function applySurfaceTitles(env,films,titleReader,posterReader,aliasReader){
 const list=(Array.isArray(films)?films:[]).filter(film=>film&&typeof film==='object');
 if(!list.length)return list;
 const items=list.map((film,index)=>({key:String(index),id:film.id,tmdbId:film.tmdbId}));
 const titles=await catalogSurfaceTitles(env,items,titleReader);
 const posters=typeof posterReader==='function'?await readSurfacePosters(titles,posterReader):null;
 const variants=typeof aliasReader==='function'?await readSurfaceAliases(titles,aliasReader):null;
 list.forEach((film,index)=>{
  const slot=titles.get(String(index));
  if(slot)paintSurfaceTitle(film,slot.display||{});
  // ADR 0243 decision 5: the proven `film.id` travels with the row, so the page links the canonical Film page. An unproven row gets none.
  if(slot?.filmId)film.filmId=slot.filmId;
  const own=variants?.get(slot?.filmId);
  if(own?.length)film.aliases=[...new Set([...(Array.isArray(film.aliases)?film.aliases:[]),...own])];
  if(posters)paintSurfacePoster(film,slot,posters);
 });
 return list;
}
async function readSurfaceAliases(titles,aliasReader){
 const ids=[...new Set([...titles.values()].map(slot=>slot?.filmId).filter(Boolean))];
 if(!ids.length)return null;
 try{return await aliasReader(ids);}catch{return null;}
}
async function readSurfacePosters(titles,posterReader){
 const ids=[...new Set([...titles.values()].map(slot=>slot?.filmId).filter(Boolean))];
 if(!ids.length)return new Map();
 try{const answer=await posterReader(ids);if(answer instanceof Map)return answer;throw failed('canonical_read_invalid');}
 catch(error){
  if(error?.code==='film_person_generation_moved'||error?.code==='canonical_read_not_authoritative'||error?.code==='film_person_held')throw error;
  const empty=new Map();
  for(const id of ids)empty.set(id,{display:{poster:null,source:null}});
  return empty;
 }
}
function paintSurfacePoster(film,slot,posters){
 if(!slot?.filmId)return;
 const display=posters.get(slot.filmId)?.display;
 film.poster=typeof display?.poster==='string'&&display.poster.startsWith('https://')?display.poster:null;
}
function keepDisplacedTitle(film,next){
 const kept=[];
 for(const value of [film.title,film.titleRu]){
  if(typeof value!=='string'||!value.trim()||value===next||kept.includes(value))continue;
  kept.push(value);
 }
 if(kept.length)film.aliases=[...new Set([...(Array.isArray(film.aliases)?film.aliases:[]),...kept])];
}
function paintSurfaceTitle(film,display){
 const state=display.state;
 if(state==='unproven'){film.titleState='unproven';return;}
 const clear=()=>{keepDisplacedTitle(film,null);film.title=null;film.titleRu=null;delete film.titleAuthority;delete film.titleStatus;delete film.titleSource;delete film.titleConflict;delete film.titleLabel;delete film.titleReason;};
 if(state==='resolved'&&display.title&&typeof display.title.value==='string'&&display.title.value.trim()){
  const value=display.title.value.trim();
  keepDisplacedTitle(film,value);
  film.title=value;film.titleRu=value;film.titleStatus=display.title.tier||null;film.titleSource=display.title.source??null;
  if(display.title.tier==='owner')film.titleAuthority='owner';else delete film.titleAuthority;
  delete film.titleConflict;delete film.titleLabel;delete film.titleReason;
  film.titleState='resolved';
  return;
 }
 clear();
 if(state==='title_conflict'){film.titleState='title_conflict';film.titleConflict=display.conflict&&Array.isArray(display.conflict.candidates)?{candidates:display.conflict.candidates.map(item=>({value:item&&item.value}))}:{candidates:[]};return;}
 if(state==='title_missing'){film.titleState='title_missing';film.titleLabel='original';return;}
 film.titleState='unavailable';
 film.titleReason=typeof display.reason==='string'&&display.reason?display.reason:'title_unavailable';
}

// AIR-833 (ADR 0245 decision 5). The same identity predicates as catalogFilmIdentityBridge plus the retirement ledger and the canonical_identity check of catalogStartedFilm, for a set of Film ids in a
// fixed number of statements per chunk (no per-Film statement). {state:'ok',tmdb,tmdbTv,lid} | {state:'conflict'|'retired'|'redirected'|'not_found', reason}. `ok` means: the Film is not a redirect source, every tmdb/tmdb_tv/letterboxd
// claim it holds, retired history apart (isRetiredHistoryClaim; listed as `retiredTmdb`), is trusted and non-conflicting with one value per scheme, no other Film and no untrusted or conflicting row claims either value, no active retirement of its movie id, a trusted movie claim and a trusted TV claim are not both present, and its canonical_identity
// (when set) names its own trusted TMDB movie claim or, for a TV-only Film, its trusted tmdb_tv claim. A Film with no external claim at all is `ok` with tmdb, tmdbTv and lid null: its identity is its film.id. Called only when the marker is open (any other state throws before a
// statement); a generation that moved during the reads is refused. tests/prediction-model-input.mjs proves these answers equal the bridge and catalogStartedFilm on every fixture state.
export const IDENTITY_PROOF_CHUNK=80;
const OWN_CLAIMS_SQL="SELECT film_id,scheme,value,trusted,conflicting FROM film_external_id WHERE scheme IN ('tmdb','tmdb_tv','letterboxd') AND film_id IN (SELECT value FROM json_each(?))";
// CROSS JOIN keeps the asked film ids on the left. An ordinary JOIN let the planner start at every (scheme) entry of film_external_id_by_scheme_value and probe the film list, which is the full-index walk. The predicates are the previous join condition.
const OTHER_CLAIMS_SQL="SELECT e.film_id AS owner,o.film_id AS other FROM json_each(?) CROSS JOIN film_external_id e ON e.film_id=json_each.value AND e.scheme IN ('tmdb','tmdb_tv','letterboxd') AND e.trusted=1 AND e.conflicting=0 CROSS JOIN film_external_id o ON o.scheme=e.scheme AND o.value=e.value WHERE o.film_id<>e.film_id OR o.trusted<>1 OR o.conflicting<>0";
const REDIRECT_SOURCES_SQL="SELECT from_id FROM film_redirect WHERE from_id IN (SELECT value FROM json_each(?))";
// derived from RETIREMENT_SQL, the one retirement predicate (a retire of the movie id that no restore supersedes), so the bulk form can never drift from the single-id form
const RETIRED_MOVIES_SQL=RETIREMENT_SQL.replace('SELECT 1 AS hit','SELECT r.movie_id').replace('r.movie_id=?','r.movie_id IN (SELECT value FROM json_each(?))').replace(' LIMIT 1','');
if(RETIRED_MOVIES_SQL===RETIREMENT_SQL||!RETIRED_MOVIES_SQL.includes('json_each(?)')||RETIRED_MOVIES_SQL.includes('LIMIT')||!RETIRED_MOVIES_SQL.startsWith('SELECT r.movie_id'))throw new Error('RETIREMENT_SQL changed shape: update the bulk retirement read');
const IDENTITY_ROWS_SQL="SELECT id,canonical_identity,"+notRemoved('film.id')+" AS live FROM film WHERE id IN (SELECT value FROM json_each(?))";
export const IDENTITY_PROOF_STATEMENTS=Object.freeze({own:OWN_CLAIMS_SQL,other:OTHER_CLAIMS_SQL,redirects:REDIRECT_SOURCES_SQL,retired:RETIRED_MOVIES_SQL,film:IDENTITY_ROWS_SQL});
export async function catalogFilmIdentityProofs(env,filmIds,options){
 const gate=await readAuthority(env);
 if(gate.state!=='open'){readSource(gate);throw failed('canonical_read_not_authoritative');}
 if(!Array.isArray(filmIds))throw failed('canonical_read_invalid');
 const list=[...new Set(filmIds)];
 for(const id of list)if(typeof id!=='string'||!/^film:.+/.test(id))throw failed('canonical_read_invalid');
 const db=database(env),out=new Map();
 try{
  for(let at=0;at<list.length;at+=IDENTITY_PROOF_CHUNK){
   const chunk=list.slice(at,at+IDENTITY_PROOF_CHUNK),bind=JSON.stringify(chunk);
   const [own,other,redirects,films]=await Promise.all([many(db,OWN_CLAIMS_SQL,[bind]),many(db,OTHER_CLAIMS_SQL,[bind]),many(db,REDIRECT_SOURCES_SQL,[bind]),removalAware(sql=>many(db,sql(IDENTITY_ROWS_SQL),[bind]))]);
   const isOwn=row=>Number(row.trusted)===1&&Number(row.conflicting)===0;
   const byFilm=new Map(),contested=new Set(other.map(row=>row.owner)),redirected=new Set(redirects.map(row=>row.from_id)),row=new Map(films.map(item=>[item.id,item]));
   for(const claim of own){if(!byFilm.has(claim.film_id))byFilm.set(claim.film_id,[]);byFilm.get(claim.film_id).push(claim);}
   // Every movie claim, doubtful ones included: a retired one is history (isRetiredHistoryClaim). Still one statement per chunk.
   const movies=[...new Set(own.filter(claim=>claim.scheme==='tmdb').map(claim=>String(claim.value)))];
   const retired=new Set(movies.length?(await many(db,RETIRED_MOVIES_SQL,[JSON.stringify(movies)])).map(item=>String(item.movie_id)):[]);
   for(const id of chunk){
    if(!row.has(id)){out.set(id,{state:'not_found',reason:'film_not_found'});continue;}
    if(redirected.has(id)){out.set(id,{state:'redirected',reason:'redirect_source'});continue;}
    // ADR 0311: a removed Film is proven for no reader of this proof (no link from a stored Event or a programme slot, no credit, no prediction input).
    if(Number(row.get(id).live)===0){out.set(id,{state:'removed',reason:'film_removed'});continue;}
    const held=byFilm.get(id)||[],history=held.filter(item=>isRetiredHistoryClaim(item,retired)).map(item=>String(item.value));
    const claims=held.filter(item=>!isRetiredHistoryClaim(item,retired)),trusted=name=>claims.filter(item=>item.scheme===name&&isOwn(item)).map(item=>String(item.value));
    const tmdb=trusted('tmdb'),tv=trusted('tmdb_tv'),lids=trusted('letterboxd');
    if(claims.some(item=>!isOwn(item))||tmdb.length>1||tv.length>1||(options?.lids!=='many'&&lids.length>1)){out.set(id,{state:'conflict',reason:'claim_conflict'});continue;}
    if(tmdb.length&&tv.length){out.set(id,{state:'conflict',reason:'claim_conflict'});continue;}
    if(contested.has(id)){out.set(id,{state:'conflict',reason:'claimed_elsewhere'});continue;}
    if(tmdb.length&&retired.has(tmdb[0])){out.set(id,{state:'retired',reason:'tmdb_retirement'});continue;}
    const identity=row.get(id).canonical_identity;
    if(tmdb.length&&identity!=null&&identity!=='tmdb:'+tmdb[0]){out.set(id,{state:'conflict',reason:'canonical_identity_disagrees'});continue;}
    if(!tmdb.length&&tv.length&&identity!=null&&identity!=='tmdb_tv:'+tv[0]){out.set(id,{state:'conflict',reason:'canonical_identity_disagrees'});continue;}
    out.set(id,{state:'ok',tmdb:tmdb[0]??null,tmdbTv:tv[0]??null,lid:lids[0]&&LID.test(lids[0])?lids[0]:null,...(history.length?{retiredTmdb:history}:{})});
   }
  }
 }catch(error){
  if(error?.code)throw error;
  throw failed('canonical_read_unavailable',error);
 }
 const again=await readServedMarker(env);
 if(again.state!=='open'||again.generation!==gate.generation)throw failed('film_person_generation_moved');
 return out;
}
// Exact film.id facts. No spelling lookup and no copy onto a Letterboxd id or a movie id: a record is kept only under
// the row's own film id, and a caller must ignore a record whose filmId is not the id it asked for. `tmdb` is that
// Film's trusted, non-conflicting, uncontested, non-retired movie claims. It is not a proof that a requested spelling
// owns them; the identity verdict's authorized claims are that proof. The caller fences the marker.
const FILM_YEAR_SQL="SELECT f.id AS film_id,m.year AS year FROM film f LEFT JOIN film_metadata m ON m.film_id=f.id WHERE f.id IN (SELECT value FROM json_each(?))";
const FILM_TMDB_SQL="SELECT e.film_id AS film_id,e.value AS value FROM film_external_id e WHERE e.scheme='tmdb' AND e.trusted=1 AND e.conflicting=0 AND e.film_id IN (SELECT value FROM json_each(?)) AND NOT EXISTS (SELECT 1 FROM film_external_id o WHERE o.scheme='tmdb' AND o.value=e.value AND NOT (o.film_id=e.film_id AND o.trusted=1 AND o.conflicting=0))";
export async function catalogFilmFactsById(env,filmIds,gate){
 if(gate?.mode!=='d1')throw failed('canonical_read_not_authoritative');
 const db=database(env);
 if(!db)throw failed('film_person_unavailable');
 const wanted=[...new Set((filmIds||[]).filter(id=>typeof id==='string'&&id.startsWith('film:')))];
 const out=new Map();
 if(!wanted.length)return out;
 try{
  const years=[],claims=[];
  for(let at=0;at<wanted.length;at+=TITLE_READ_CHUNK){
   const bind=JSON.stringify(wanted.slice(at,at+TITLE_READ_CHUNK));
   years.push(...await many(db,FILM_YEAR_SQL,[bind]));
   claims.push(...await many(db,FILM_TMDB_SQL,[bind]));
  }
  const asked=new Set(wanted);
  for(const row of years)if(asked.has(row.film_id))out.set(row.film_id,{filmId:row.film_id,year:Number.isInteger(row.year)?row.year:null,tmdb:[]});
  const movies=[...new Set(claims.map(row=>String(row.value)).filter(value=>/^[1-9]\d{0,11}$/.test(value)))];
  const retired=new Set();
  for(let at=0;at<movies.length;at+=TITLE_READ_CHUNK)for(const row of await many(db,RETIRED_MOVIES_SQL,[JSON.stringify(movies.slice(at,at+TITLE_READ_CHUNK))]))retired.add(String(row.movie_id));
  for(const row of claims){
   const record=out.get(row.film_id),value=String(row.value);
   if(!record||record.filmId!==row.film_id||retired.has(value)||!/^[1-9]\d{0,11}$/.test(value)||record.tmdb.includes(value))continue;
   record.tmdb.push(value);
  }
  for(const record of out.values())record.tmdb.sort();
 }catch(error){if(error?.code)throw error;throw failed('canonical_read_unavailable',error);}
 return out;
}

// AIR-516, title from the shared canonical display-title responsibility (ADR 0243 decisions 2 and 9). The canonical Film behind the id of POST /api/started
// (a Letterboxd lid or tmdb_<n>, the spelling the mark is stored under): {state:'found',film:{filmId,title,titleState,year,tmdb,...}} | {state:'absent'|'conflict'|'retired'}.
// The identity is the verified bridge above (never a title, a year or a slug), so a Film with a trusted Letterboxd id and no TMDB claim is found with `tmdb:null`; `tmdb` is the Film's one
// trusted, non-conflicting movie claim and nothing else. The TITLE is not chosen here: once the Film is found, `titleReader(filmIds)` is the shared responsibility (`displayTitles`: current
// owner evidence, `owner_conflict` as a typed outcome with no lower tier and no original-title fallback, then the shared localization policy). `title_missing` may carry the original title as
// a labelled fallback. A title read that fails without an authority-fence code leaves `titleState:'unavailable'` and the identity verdict intact, including an ordinary SELECT failure inside the title reader (`canonical_read_unavailable`). A fence code (held, the marker not open, a generation that moved, or the catalog not authoritative) is rethrown and is never reported as absent. An unreadable identity row still throws `canonical_read_unavailable` from this function before the title reader. Without a reader the identity answer stands and the title is only that labelled original-title
// fallback, never a private localization tier. The year is the stored metadata year. Called only at `open`: held, an unreadable marker and any other state throw before a statement, and a
// generation that moved during the reads, including the title read, is refused. Reads only; the caller writes nothing before this answers.
const STARTED_TITLE_FENCE=new Set(['film_person_held','film_person_unavailable','film_person_generation_moved','canonical_read_not_authoritative']);
function startedDisplay(entry,original){
 const text=value=>typeof value==='string'&&value.trim()?value.trim():null;
 if(entry&&entry.tier==='owner_conflict'){
  const candidates=(Array.isArray(entry.ownerConflict)?entry.ownerConflict:[]).map(item=>text(item?.value)).filter(Boolean).map(value=>({value}));
  return {title:null,titleState:'title_conflict',titleConflict:{candidates}};
 }
 const value=entry?text(entry.value):null;
 if(value)return {title:value,titleState:'resolved',titleTier:entry.tier??null,titleSource:entry.source??null};
 const fallback=text(original);
 return {title:fallback,titleState:'title_missing',...(fallback?{titleFallback:{value:fallback,label:'original_title'}}:{})};
}
const STARTED_SQL=`SELECT f.canonical_identity AS canonical_identity,f.original_title AS original_title,m.year AS year,${notRemoved('f.id')} AS live FROM film f LEFT JOIN film_metadata m ON m.film_id=f.id WHERE f.id=?`;
export async function catalogStartedFilm(env,id,titleReader){
 const gate=await readAuthority(env),db=database(env);
 if(gate.state!=='open'){readSource(gate);throw failed('canonical_read_not_authoritative');}
 const bridge=await catalogFilmIdentityBridge(env,id);
 if(bridge.state!=='ok')return {state:bridge.state,generation:gate.generation};
 let row,retired=null;
 try{
  // The owner's append-only retirement ledger (as the film route reads it): a retire of the Film's movie id that no restore supersedes retires it, whatever Film row exists.
  if(bridge.tmdb)retired=await one(db,RETIREMENT_SQL,[bridge.tmdb]);
  if(!retired)row=await removalAware(sql=>one(db,sql(STARTED_SQL),[bridge.filmId]));
 }catch(error){throw failed('canonical_read_unavailable',error);}
 if(retired){
  const again=await readServedMarker(env);
  if(again.state!=='open'||again.generation!==gate.generation)throw failed('film_person_generation_moved');
  return {state:'retired',generation:gate.generation};
 }
 // A claim without its Film row cannot be (foreign key): the store is inconsistent, not absent.
 if(!row)throw failed('canonical_read_unavailable');
 // A Film that records another canonical identity than its own trusted TMDB claim is a disagreement, never silently served.
 if(bridge.tmdb&&row.canonical_identity!=null&&row.canonical_identity!=='tmdb:'+bridge.tmdb)return {state:'conflict',generation:gate.generation};
 if(!bridge.tmdb&&bridge.tmdbTv&&row.canonical_identity!=null&&row.canonical_identity!=='tmdb_tv:'+bridge.tmdbTv)return {state:'conflict',generation:gate.generation};
 let display;
 if(typeof titleReader==='function'){
  let answer;
  try{answer=await titleReader([bridge.filmId]);}
  catch(error){
   if(STARTED_TITLE_FENCE.has(error?.code))throw error;
   const reason=typeof error?.code==='string'&&/^[a-z][a-z0-9_]{1,63}$/.test(error.code)?error.code:'title_unavailable';
   display={title:null,titleState:'unavailable',titleReason:reason};
  }
  if(!display){
   const titles=answer?.titles instanceof Map?answer.titles:(answer&&answer.titles&&typeof answer.titles==='object'&&!Array.isArray(answer.titles)?new Map(Object.entries(answer.titles)):null);
   if(!titles)throw failed('canonical_read_invalid');
   display=startedDisplay(titles.get(bridge.filmId),row.original_title);
  }
 }else display=startedDisplay(null,row.original_title);
 const again=await readServedMarker(env);
 if(again.state!=='open'||again.generation!==gate.generation)throw failed('film_person_generation_moved');
 const originalTitle=typeof row.original_title==='string'&&row.original_title.trim()?row.original_title.trim():null;
 // ADR 0311: `removed` travels beside `found`, so an existing mark can still be cleared while a new one is refused.
 return {state:'found',generation:gate.generation,...(Number(row.live)===0?{removed:true}:{}),film:{filmId:bridge.filmId,title:display.title,titleState:display.titleState,originalTitle,year:Number.isInteger(row.year)?row.year:null,tmdb:bridge.tmdb,...(bridge.tmdbTv?{tmdbTv:bridge.tmdbTv}:{}),...(display.titleTier!==undefined?{titleTier:display.titleTier,titleSource:display.titleSource??null}:{}),...(display.titleConflict?{titleConflict:display.titleConflict}:{}),...(display.titleFallback?{titleFallback:display.titleFallback}:{}),...(display.titleReason?{titleReason:display.titleReason}:{})}};
}
// The title of one Film already admitted by catalogStartedFilm. Identity is not read again: a claim that moves after the admission cannot change this transition's film id, TMDB claim or witness.
// The marker generation must still be the admission's, before and after the title read. A fence code is rethrown; any other title-reader failure leaves the admitted identity and stores no label.
export async function catalogStartedTitle(env,admitted,titleReader){
 if(typeof titleReader!=='function'||typeof admitted?.filmId!=='string'||!admitted.filmId)throw failed('canonical_read_invalid');
 const gate=await readAuthority(env);
 if(gate.state!=='open'){readSource(gate);throw failed('canonical_read_not_authoritative');}
 if(admitted.generation!=null&&gate.generation!==admitted.generation)throw failed('film_person_generation_moved');
 let display;
 try{
  const answer=await titleReader([admitted.filmId]);
  const titles=answer?.titles instanceof Map?answer.titles:(answer&&answer.titles&&typeof answer.titles==='object'&&!Array.isArray(answer.titles)?new Map(Object.entries(answer.titles)):null);
  if(!titles)throw failed('canonical_read_invalid');
  display=startedDisplay(titles.get(admitted.filmId),admitted.originalTitle??null);
 }catch(error){
  if(error?.code==='canonical_read_invalid'||STARTED_TITLE_FENCE.has(error?.code))throw error;
  const reason=typeof error?.code==='string'&&/^[a-z][a-z0-9_]{1,63}$/.test(error.code)?error.code:'title_unavailable';
  display={title:null,titleState:'unavailable',titleReason:reason};
 }
 const again=await readServedMarker(env);
 if(again.state!=='open'||again.generation!==gate.generation)throw failed('film_person_generation_moved');
 return {filmId:admitted.filmId,tmdb:admitted.tmdb??null,year:admitted.year??null,originalTitle:admitted.originalTitle??null,title:display.title,titleState:display.titleState,...(display.titleTier!==undefined?{titleTier:display.titleTier,titleSource:display.titleSource??null}:{}),...(display.titleConflict?{titleConflict:display.titleConflict}:{}),...(display.titleFallback?{titleFallback:display.titleFallback}:{}),...(display.titleReason?{titleReason:display.titleReason}:{})};
}

// Slice 2 (P4b): the titles.json consumers of the programme and watchlist routes. titles.json is a former mutable canonical mirror (frozen at `open`, owner decision 4); the
// same facts live in film_dimension('localization') (materialised by the canonical writers) and film_external_id. One SELECT per request: the film ids go in as ONE JSON text
// (json_each), never one statement per film. The count of films is capped (the rows cannot exceed the ids asked for: one localization row per Film), and a request above the cap fails closed (503), never a silent partial answer.
// One statement per chunk of at most TITLE_READ_CHUNK ids (the id list is one bound JSON text, about 45 KB at the chunk size). The real catalogue (about 9.3k Films, about 6.7k in the
// programme window) takes 5 statements; the cap only stops a runaway document.
export const TITLE_READ_CHUNK=1500;
export const TITLE_READ_MAX_FILMS=20000;
const TITLE_SQL=`SELECT d.film_id AS film_id,d.value AS value,d.provenance_json AS provenance_json,(SELECT e.value FROM film_external_id e WHERE e.film_id=d.film_id AND e.scheme='tmdb' AND e.trusted=1 AND e.conflicting=0 ORDER BY e.value LIMIT 1) AS tmdb FROM film_dimension d WHERE d.dimension='localization' AND d.status='provisional' AND d.value IS NOT NULL AND d.value<>'' AND d.film_id IN (SELECT value FROM json_each(?)) ORDER BY d.film_id DESC LIMIT ?`;
// The film id the canonical writers give a stored spelling (the rule of canonicalFilmId in src/domain/film-person.js, repeated here: this module imports nothing else).
const titleFilmId=id=>{const tmdb=/^tmdb_(\d+)$/.exec(id);return tmdb?'film:tmdb:'+tmdb[1]:'film:'+id;};

// AIR-697. A Watchlist member keyed by its Letterboxd id (`21io`) whose record carries the typed movie link of its TMDB id owns no `film:21io` row: the canonical Film is `film:tmdb:<n>`. Its localization is read
// only from the owner of the verified identity bridge (catalogFilmIdentityBridge: same refusal semantics), whose one trusted movie claim equals the typed link, with no active retirement and no canonical_identity
// disagreement. A direct spelling row is never proof of ownership; a refusal yields no title and never a foreign row.
// The bulk form of that proof, one statement per chunk of [lid,tmdb] pairs: the same predicates as catalogFilmIdentityBridge (one trusted, non-conflicting owner of the Letterboxd id and of the TMDB id, no other Film or untrusted/conflicting claim of either value, the owner not a redirect source, only one trusted value of each scheme on the owner, no untrusted or conflicting claim of it), the owner's open retirement ledger and canonical_identity, and the owner's own localization.
const OWNER_TITLES_SQL=`SELECT d.film_id AS film_id,d.value AS value,d.provenance_json AS provenance_json,json_extract(j.value,'$[0]') AS lid,json_extract(j.value,'$[1]') AS tmdb FROM json_each(?) j INNER JOIN film_external_id l ON l.scheme='letterboxd' AND l.value=json_extract(j.value,'$[0]') AND l.trusted=1 AND l.conflicting=0 INNER JOIN film_external_id t ON t.film_id=l.film_id AND t.scheme='tmdb' AND t.value=json_extract(j.value,'$[1]') AND t.trusted=1 AND t.conflicting=0 INNER JOIN film f ON f.id=l.film_id INNER JOIN film_dimension d ON d.film_id=l.film_id AND d.dimension='localization' AND d.status='provisional' AND d.value IS NOT NULL AND d.value<>'' WHERE NOT EXISTS (SELECT 1 FROM film_external_id o WHERE ((o.scheme='letterboxd' AND o.value=l.value) OR (o.scheme='tmdb' AND o.value=t.value)) AND (o.film_id<>l.film_id OR o.trusted<>1 OR o.conflicting<>0)) AND NOT EXISTS (SELECT 1 FROM film_external_id w WHERE w.film_id=l.film_id AND w.scheme IN ('tmdb','letterboxd') AND (w.trusted<>1 OR w.conflicting<>0 OR (w.scheme='letterboxd' AND w.value<>l.value) OR (w.scheme='tmdb' AND w.value<>t.value))) AND NOT EXISTS (SELECT 1 FROM film_external_id v WHERE v.film_id=l.film_id AND v.scheme='tmdb_tv' AND v.trusted=1 AND v.conflicting=0) AND NOT EXISTS (SELECT 1 FROM film_redirect r WHERE r.from_id=l.film_id) AND NOT EXISTS (SELECT 1 FROM tmdb_retirement_decision x WHERE x.movie_id=t.value AND x.kind='retire' AND NOT EXISTS (SELECT 1 FROM tmdb_retirement_decision y WHERE y.supersedes_seq=x.seq)) AND (f.canonical_identity IS NULL OR f.canonical_identity='tmdb:'||t.value) ORDER BY d.film_id DESC LIMIT ?`;
// ADR 0262. The same owner-title proof for a Letterboxd id whose Film is identified by tmdb_tv. The TV number is never compared with a movie id, and the movie retirement ledger is not applied. An untrusted movie claim is evidence, not a second identity.
const OWNER_TV_TITLES_SQL=`SELECT d.film_id AS film_id,d.value AS value,d.provenance_json AS provenance_json,json_extract(j.value,'$[0]') AS lid,json_extract(j.value,'$[1]') AS tmdb FROM json_each(?) j INNER JOIN film_external_id l ON l.scheme='letterboxd' AND l.value=json_extract(j.value,'$[0]') AND l.trusted=1 AND l.conflicting=0 INNER JOIN film_external_id t ON t.film_id=l.film_id AND t.scheme='tmdb_tv' AND t.value=json_extract(j.value,'$[1]') AND t.trusted=1 AND t.conflicting=0 INNER JOIN film f ON f.id=l.film_id INNER JOIN film_dimension d ON d.film_id=l.film_id AND d.dimension='localization' AND d.status='provisional' AND d.value IS NOT NULL AND d.value<>'' WHERE NOT EXISTS (SELECT 1 FROM film_external_id o WHERE ((o.scheme='letterboxd' AND o.value=l.value) OR (o.scheme='tmdb_tv' AND o.value=t.value)) AND (o.film_id<>l.film_id OR o.trusted<>1 OR o.conflicting<>0)) AND NOT EXISTS (SELECT 1 FROM film_external_id w WHERE w.film_id=l.film_id AND w.scheme IN ('tmdb_tv','letterboxd') AND (w.trusted<>1 OR w.conflicting<>0 OR (w.scheme='letterboxd' AND w.value<>l.value) OR (w.scheme='tmdb_tv' AND w.value<>t.value))) AND NOT EXISTS (SELECT 1 FROM film_external_id v WHERE v.film_id=l.film_id AND v.scheme='tmdb' AND v.trusted=1 AND v.conflicting=0) AND NOT EXISTS (SELECT 1 FROM film_redirect r WHERE r.from_id=l.film_id) AND (f.canonical_identity IS NULL OR f.canonical_identity='tmdb_tv:'||t.value) ORDER BY d.film_id DESC LIMIT ?`;
const typedMovieTmdb=film=>{const id=film?.tmdbId==null?'':String(film.tmdbId),link=film?.tmdbLink;return /^[1-9]\d{0,11}$/.test(id)&&link?.status==='resolved'&&link.link?.type==='movie'&&String(link.link.id)===id?id:null;};
const typedTvTmdb=film=>{const id=film?.tmdbTv==null?'':String(film.tmdbTv),link=film?.tmdbLink;return /^[1-9]\d{0,11}$/.test(id)&&link?.status==='resolved'&&link.link?.type==='tv'&&String(link.link.id)===id?id:null;};

// After the reads: the marker is read again. The answer stands only if it is the state and the generation the gate saw (a move to open or held refuses).
// CROSS JOIN pins the order ids -> claim -> movie: left to the planner, D1 drove from every `tmdb` claim and read ~500k rows per call (production, 2026-12-23).
// AIR-697 serving: the verified movie of each Letterboxd id, in one statement per chunk. Same predicates as catalogFilmIdentityBridge plus the open retirement ledger and canonical_identity. Returns [lid,tmdb] pairs. No writes. A gate that is not d1 returns nothing.
const VERIFIED_MOVIE_SQL=`SELECT j.value AS lid,t.value AS tmdb FROM json_each(?) j CROSS JOIN film_external_id l ON l.scheme='letterboxd' AND l.value=j.value AND l.trusted=1 AND l.conflicting=0 CROSS JOIN film_external_id t ON t.film_id=l.film_id AND t.scheme='tmdb' AND t.trusted=1 AND t.conflicting=0 AND t.value GLOB '[1-9]*' INNER JOIN film f ON f.id=l.film_id WHERE NOT EXISTS (SELECT 1 FROM film_external_id o WHERE ((o.scheme='letterboxd' AND o.value=l.value) OR (o.scheme='tmdb' AND o.value=t.value)) AND (o.film_id<>l.film_id OR o.trusted<>1 OR o.conflicting<>0)) AND NOT EXISTS (SELECT 1 FROM film_external_id w WHERE w.film_id=l.film_id AND w.scheme IN ('tmdb','letterboxd') AND (w.trusted<>1 OR w.conflicting<>0 OR (w.scheme='letterboxd' AND w.value<>l.value) OR (w.scheme='tmdb' AND w.value<>t.value))) AND NOT EXISTS (SELECT 1 FROM film_external_id v WHERE v.film_id=l.film_id AND v.scheme='tmdb_tv' AND v.trusted=1 AND v.conflicting=0) AND NOT EXISTS (SELECT 1 FROM film_redirect r WHERE r.from_id=l.film_id) AND NOT EXISTS (SELECT 1 FROM tmdb_retirement_decision x WHERE x.movie_id=t.value AND x.kind='retire' AND NOT EXISTS (SELECT 1 FROM tmdb_retirement_decision y WHERE y.supersedes_seq=x.seq)) AND (f.canonical_identity IS NULL OR f.canonical_identity='tmdb:'||t.value) LIMIT ?`;
export async function verifiedLetterboxdMovies(env,lids){
 const gate=await catalogReaderGate(env);
 if(gate.mode!=='d1')return [];
 const db=database(env);
 if(!db)throw failed('film_person_unavailable');
 const wanted=[...new Set((lids||[]).map(String).filter(id=>LID.test(id)&&!id.startsWith('tmdb_')))];
 const out=[];
 for(let at=0;at<wanted.length;at+=TITLE_READ_CHUNK){
  const chunk=wanted.slice(at,at+TITLE_READ_CHUNK);
  let rows;
  try{rows=await many(db,VERIFIED_MOVIE_SQL,[JSON.stringify(chunk),chunk.length]);}
  catch(error){throw failed('canonical_read_unavailable',error);}
  for(const row of rows)if(row.lid&&row.tmdb)out.push([String(row.lid),String(row.tmdb)]);
 }
 await catalogReaderStill(env,gate);
 return out;
}

export async function catalogReaderStill(env,gate){
 const again=await readServedMarker(env);
 if(again.state!==gate.state||again.generation!==gate.generation)throw failed('film_person_generation_moved');
}

// films: the documents' film objects ({id,tmdbId}). Returns {[id]:{title,tmdbId,status:'provisional',sources}}: exactly the rows the R2 titles.json dictionary would hold for
// them (a row is used by presentLocalized only when its tmdbId equals the film's, so the tmdb id is the Film's trusted, non-conflicting TMDB claim, typed like the document's).
// Called only for a gate of mode d1; every other state throws before a statement.
export async function catalogTitlesFromD1(env,films,gate){
 if(gate?.mode!=='d1')throw failed('canonical_read_not_authoritative');
 const db=database(env);
 if(!db)throw failed('film_person_unavailable');
 const byId=new Map();
 for(const film of Array.isArray(films)?films:[]){if(!film||film.id==null)continue;const key=String(film.id);if(!byId.has(key)||((typedMovieTmdb(byId.get(key))===null&&typedTvTmdb(byId.get(key))===null)&&(typedMovieTmdb(film)!==null||typedTvTmdb(film)!==null)))byId.set(key,film);}
 if(byId.size>TITLE_READ_MAX_FILMS)throw failed('canonical_read_unavailable');
 const out={};
 if(byId.size){
  const wanted=new Map();
  for(const id of byId.keys()){const own='film:'+id,tmdb=titleFilmId(id);wanted.set(own,id);if(tmdb!==own&&!wanted.has(tmdb))wanted.set(tmdb,id);}
  const keys=[...wanted.keys()],rows=[];
  for(let at=0;at<keys.length;at+=TITLE_READ_CHUNK){
   const chunk=keys.slice(at,at+TITLE_READ_CHUNK);
   try{rows.push(...await many(db,TITLE_SQL,[JSON.stringify(chunk),chunk.length]));}
   catch(error){throw failed('canonical_read_unavailable',error);}
  }
  const ownerRows=[],decided=new Set(),pairs=[],tvPairs=[];
  for(const [id,film] of byId){
   if(/^tmdb_/.test(id)||!LID.test(id))continue;
   const tmdb=typedMovieTmdb(film),tv=typedTvTmdb(film);
   if(tmdb){decided.add(id);pairs.push([id,tmdb]);}
   else if(tv){decided.add(id);tvPairs.push([id,tv]);}
  }
  for(let at=0;at<pairs.length;at+=TITLE_READ_CHUNK){
   const chunk=pairs.slice(at,at+TITLE_READ_CHUNK);
   try{for(const row of await many(db,OWNER_TITLES_SQL,[JSON.stringify(chunk),chunk.length]))ownerRows.push({row,id:row.lid});}
   catch(error){throw failed('canonical_read_unavailable',error);}
  }
  for(let at=0;at<tvPairs.length;at+=TITLE_READ_CHUNK){
   const chunk=tvPairs.slice(at,at+TITLE_READ_CHUNK);
   try{for(const row of await many(db,OWNER_TV_TITLES_SQL,[JSON.stringify(chunk),chunk.length]))ownerRows.push({row,id:row.lid,tv:true});}
   catch(error){throw failed('canonical_read_unavailable',error);}
  }
  const put=(row,id,tv=false)=>{
   let sources=null;
   try{const provenance=row.provenance_json==null?null:JSON.parse(row.provenance_json);sources=provenance&&Object.prototype.hasOwnProperty.call(provenance,'sources')?provenance.sources:null;}catch{throw failed('canonical_read_unavailable');}
   if(tv){out[id]={title:row.value,tmdbId:undefined,tmdbTv:row.tmdb==null?undefined:String(row.tmdb),status:'provisional',sources};return;}
   const tmdb=row.tmdb==null?undefined:typeof byId.get(id).tmdbId==='number'?Number(row.tmdb):String(row.tmdb);
   out[id]={title:row.value,tmdbId:tmdb,status:'provisional',sources};
  };
  for(const row of rows){
   const id=wanted.get(row.film_id);
   // The id's own spelling wins over its tmdb spelling when both Films exist (the rows come own spelling first: ORDER BY film_id DESC).
   if(id===undefined||decided.has(id)||(out[id]&&row.film_id!=='film:'+id))continue;
   put(row,id);
  }
  for(const {row,id,tv} of ownerRows)if(!out[id])put(row,id,tv===true);
 }
 await catalogReaderStill(env,gate);
 return out;
}

const PEOPLE_MODE=`(SELECT mode FROM canonical_person_authority WHERE id=1)`;
const PEOPLE_SQL=`SELECT p.role_id AS role_id,d.value AS value,d.status AS status,d.authority AS authority FROM person_dimension d INNER JOIN person p ON p.id=d.person_id WHERE d.dimension='localization' AND d.status IN ('provisional','reviewed') AND COALESCE(d.source,'')<>'dictionary' AND COALESCE(d.authority,'')<>'dictionary' AND d.value IS NOT NULL AND d.value<>'' AND p.id IN (SELECT value FROM json_each(?)) ORDER BY p.role_id, CASE d.status WHEN 'reviewed' THEN 0 ELSE 1 END LIMIT CASE WHEN ${PEOPLE_MODE} IS NOT 'canonical' THEN ? ELSE 0 END`;
// Canonical dictionary rows: follow a retired id (at most eight redirects) to the current holder and return that holder's name facts.
// The anchor LIMIT is 0 unless the mode is canonical, so a legacy read does not walk person_redirect or person_record.
const PEOPLE_HOP=`WITH RECURSIVE hop(person_id,cur,n) AS (SELECT value,value,0 FROM json_each(?) WHERE ${PEOPLE_MODE}='canonical' UNION ALL SELECT h.person_id,r.to_person_id,h.n+1 FROM hop h INNER JOIN person_redirect r ON r.from_id=h.cur WHERE h.n<8)`;
const PEOPLE_LANDED=`(SELECT h.person_id AS person_id,COALESCE((SELECT m.person_id FROM person_record m WHERE m.record_id=h.cur LIMIT 1),(SELECT m.person_id FROM person_record m WHERE m.person_id=h.cur LIMIT 1)) AS holder FROM hop h WHERE NOT EXISTS (SELECT 1 FROM person_redirect r WHERE r.from_id=h.cur)) landed`;
const PEOPLE_CANONICAL_SQL=`${PEOPLE_HOP} SELECT landed.person_id AS person_id,landed.holder AS holder,(SELECT revision FROM canonical_revision WHERE kind='person' AND id=landed.holder) AS revision,(SELECT group_concat(record_id,char(1)) FROM (SELECT record_id FROM person_record WHERE person_id=landed.holder ORDER BY record_id)) AS sig,${PERSON_NAME_FACTS_SQL('landed.holder')} AS name_facts,${PERSON_ORIGINAL_SQL('landed.holder')} AS original FROM ${PEOPLE_LANDED} WHERE landed.holder IS NOT NULL`;
const PEOPLE_FENCE_SQL=`${PEOPLE_HOP} SELECT landed.person_id AS person_id,landed.holder AS holder,(SELECT revision FROM canonical_revision WHERE kind='person' AND id=landed.holder) AS revision,(SELECT group_concat(record_id,char(1)) FROM (SELECT record_id FROM person_record WHERE person_id=landed.holder ORDER BY record_id)) AS sig,${PERSON_NAME_FACTS_SQL('landed.holder')} AS name_facts FROM ${PEOPLE_LANDED} WHERE landed.holder IS NOT NULL`;
// Slice 4 (AIR-499): people.json consumers of the admin snapshot. Bounded SELECTs of the requested role ids (chunks of
// TITLE_READ_CHUNK). The R2 cache is keyed by roleId; D1 stores person.id as person:<roleId>. Missing optional names are
// omitted, not a read error.
const CAST_CAP=200;
// Films of one set-based credit batch. The batches run one after another, so other D1 requests can run between them.
export const CAST_FILMS_CHUNK=100;
const CAST_SQL='SELECT mode,generation FROM canonical_person_authority WHERE id=1';
const absentTable=error=>/no such table/i.test(String(error?.message||error))||/no such table/i.test(String(error?.cause?.message||''));
const castOwn=id=>{const tmdb=/^tmdb_(\d+)$/.exec(String(id));return tmdb?'film:tmdb:'+tmdb[1]:'film:'+id;};
const chunked=async(db,ids,read)=>{const out=[];for(let at=0;at<ids.length;at+=TITLE_READ_CHUNK)out.push(...await read(ids.slice(at,at+TITLE_READ_CHUNK)));return out;};
export function projectCastRows(rows){
 const named=[];let creditsPartial=false;
 const text=value=>typeof value==='string'&&value.trim()?value:null;// a whitespace-only alias is not a name
 for(const role of ['director','actor']){
  const roleRows=rows.filter(item=>item.role===role);
  if(roleRows.length>CAST_CAP||roleRows.some(item=>Number(item.probe_full)===1))creditsPartial=true;
  for(const item of roleRows.slice(0,CAST_CAP)){
   let display;try{display=item.display??canonicalCreditName(item,declaredLanguage);}catch{throw failed('canonical_read_unavailable');}
   const person={id:String(item.role_id),name:text(display.name),holder:String(item.person_id)};
   if(text(display.original))person.original=display.original;
   named.push({role,person,holder:String(item.person_id),name:person.name??null,revision:item.holder_revision==null?null:Number(item.holder_revision)});
  }
 }
 const people=role=>named.filter(item=>item.role===role&&text(item.person.name)).map(item=>item.person);
 return {directors:people('director'),actors:people('actor'),creditsPartial,creditsUnnamed:named.filter(item=>!text(item.person.name)).length,holders:named.map(item=>({id:item.holder,name:item.name,revision:item.revision}))};
}
// AIR-764. One person-mode proof for the cast embedded in GET /api/programme (the `films` members only, AIR-993) and GET /api/watchlist.
// No database, or the explicit absence of canonical_person_authority, is the stand-in: the stored cast stays, and catalogCastStill checks that the stand-in still holds.
// A missing marker row or any mode other than legacy or canonical refuses. Legacy keeps the stored cast and reads no credit row. Canonical replaces the response only.
// Film identity is the exact id, then a redirect even when the source Film row is gone (a merge deletes the row and keeps the redirect), otherwise the sole trusted non-conflicting letterboxd or tmdb_<n> claim (identityClaim). A numeric tmdbId and a physical film:tmdb:<n> row are not proof of an external key. The landed Film uses catalogFilmIdentityProofs with several trusted Letterboxd ids allowed; retirement, a contested claim and canonical_identity still withhold. The prediction proof stays strict for its own callers. Unproven, conflicting and broken redirects are withheld, not shown as an empty cast. Only the landed Film must still be a row. Every served Film is read; there is no smaller response cap.
// Read cost (owner direction 28 Dec 2026). The programme's cast re-read the credit rows and the name facts of thousands of Persons on every request. Both are now kept in this isolate, each under the revision that every
// write of them bumps in the same batch: a Film's selected credit holders under the Film revision (credits, a merge or split that moves a record), a Person's name under the Person revision (every name, alias,
// membership and owner write). The revisions are read on every request, so a kept value is served only while nothing about it moved; identity (claims, redirects, retirement, proofs) is never kept. The hour is the
// backstop for a write that bumps no revision. `keep` is the caller's per-isolate owner of the memory; without it nothing is kept. Nothing is stored: a GET writes nothing (ADR 0107).
// Each read is kept as soon as it answers, also when the request is refused later: a cold read that D1 refuses for load (`window_limit`) otherwise starts over from nothing and repeats the same load. A kept entry is
// never served on trust: the next request checks its revision, and an entry read after a write carries the older revision and is read again. Facts that give no name are not kept early.
export const CAST_MEMORY_TTL_MS=3600000;
const CAST_MEMORY_FILMS=5000,CAST_MEMORY_HOLDERS=40000,CAST_HOLDERS_CHUNK=500;
const castMemories=new WeakMap();
function castMemory(owner,generation){
 let memory=castMemories.get(owner);
 if(!memory||memory.generation!==generation||memory.films.size>CAST_MEMORY_FILMS||memory.holders.size>CAST_MEMORY_HOLDERS)castMemories.set(owner,memory={generation,films:new Map(),holders:new Map()});
 return memory;
}
export async function catalogEmbeddedCast(env,films,{keep=null}={}){
 const list=(Array.isArray(films)?films:[]).filter(film=>film&&film.id!=null);
 const db=database(env);
 if(!db)return {kind:'standin',cast:null};
 let proof;
 try{proof=await one(db,CAST_SQL);}
 catch(error){if(absentTable(error))return {kind:'standin',cast:null};throw failed('canonical_read_unavailable',error);}
 if(!proof||(proof.mode!=='legacy'&&proof.mode!=='canonical'))throw failed('canonical_read_unavailable');
 const fenced={kind:'fenced',mode:proof.mode,generation:proof.generation,cast:null};
 if(proof.mode!=='canonical'||!list.length)return fenced;
 if(list.length>TITLE_READ_MAX_FILMS)throw failed('canonical_read_unavailable');
 const ownIds=[...new Set(list.filter(film=>!/^tmdb_\d+$/.test(String(film.id))).map(film=>castOwn(film.id)))];
 let present;
 try{present=new Set(ownIds.length?(await chunked(db,ownIds,chunk=>many(db,'SELECT id FROM film WHERE id IN (SELECT value FROM json_each(?))',[JSON.stringify(chunk)]))).map(row=>row.id):[]);}
 catch(error){throw failed('canonical_read_unavailable',error);}
 const missingOwn=ownIds.filter(id=>!present.has(id));
 let redirectOnly=new Set();
 try{redirectOnly=new Set(missingOwn.length?(await chunked(db,missingOwn,chunk=>many(db,'SELECT from_id FROM film_redirect WHERE from_id IN (SELECT value FROM json_each(?))',[JSON.stringify(chunk)]))).map(row=>row.from_id):[]);}
 catch(error){throw failed('canonical_read_unavailable',error);}
 const unresolved=[];
 for(const film of list){const key=String(film.id),own=castOwn(key);if(!/^tmdb_\d+$/.test(key)&&(present.has(own)||redirectOnly.has(own)))continue;unresolved.push(key);}
 const values=[...new Set(unresolved.flatMap(id=>{const tmdb=/^tmdb_(\d+)$/.exec(id);return tmdb?[tmdb[1]]:[id];}))];
 let claims=[];
 try{if(values.length)claims=await chunked(db,values,chunk=>many(db,EXT_VALUE_SQL,[JSON.stringify(chunk)]));}
 catch(error){throw failed('canonical_read_unavailable',error);}
 const byValue=new Map();
 for(const row of claims){const key=row.scheme+'\u0000'+String(row.value);if(!byValue.has(key))byValue.set(key,[]);byValue.get(key).push(row);}
 const claimOf=(scheme,value)=>identityClaim(byValue.get(scheme+'\u0000'+String(value))||[],scheme,value);
 const chosen=new Map();
 const external=new Map();
 const seeds=[];
 let retiredMovies;
 try{retiredMovies=new Set(values.length?(await chunked(db,values.filter(value=>/^[1-9]\d*$/.test(value)),chunk=>many(db,RETIRED_MOVIES_SQL,[JSON.stringify(chunk)]))).map(row=>String(row.movie_id)):[]);}
 catch(error){throw failed('canonical_read_unavailable',error);}
 for(const film of list){
  const key=String(film.id),own=castOwn(film.id);
  if(!/^tmdb_\d+$/.test(key)&&(present.has(own)||redirectOnly.has(own))){chosen.set(key,{id:own});seeds.push(own);continue;}
  const tmdb=/^tmdb_(\d+)$/.exec(key);
  const claim=tmdb?claimOf('tmdb',tmdb[1]):claimOf('letterboxd',key);
  if(claim.conflict||!claim.filmId||(tmdb&&retiredMovies.has(tmdb[1])))chosen.set(key,{unavailable:true});
  else{chosen.set(key,{id:claim.filmId});external.set(key,{scheme:tmdb?'tmdb':'letterboxd',value:tmdb?tmdb[1]:key,filmId:claim.filmId});seeds.push(claim.filmId);}
 }
 const hop=new Map();
 const queried=new Set();
 let frontier=[...new Set(seeds)];
 try{
  for(let depth=0;depth<8&&frontier.length;depth++){
   for(const id of frontier)queried.add(id);
   const rows=await chunked(db,frontier,chunk=>many(db,'SELECT from_id,to_film_id FROM film_redirect WHERE from_id IN (SELECT value FROM json_each(?))',[JSON.stringify(chunk)]));
   const next=[];
   for(const row of rows){if(hop.has(row.from_id))continue;hop.set(row.from_id,row.to_film_id);next.push(row.to_film_id);}
   frontier=[...new Set(next)];
  }
 }catch(error){throw failed('canonical_read_unavailable',error);}
 const openEnded=new Set(frontier);
 const targets=new Set();
 for(const item of chosen.values()){
  if(!item.id)continue;
  const seen=new Set();let id=item.id;
  while(hop.has(id)){
   if(seen.has(id)||seen.size>=8){item.unavailable=true;item.id=null;break;}
   seen.add(id);id=hop.get(id);
  }
  if(!item.unavailable&&openEnded.has(id)){item.unavailable=true;item.id=null;}
  item.chain=item.unavailable?[]:[...seen,id];
  item.id=item.unavailable?null:id;
  if(item.id){targets.add(item.id);for(const step of item.chain)targets.add(step);}
 }
 const targetList=[...targets];
 let known;
 try{known=new Set(targetList.length?(await chunked(db,targetList,chunk=>many(db,'SELECT id FROM film WHERE id IN (SELECT value FROM json_each(?))',[JSON.stringify(chunk)]))).map(row=>row.id):[]);}
 catch(error){throw failed('canonical_read_unavailable',error);}
 for(const item of chosen.values())if(item.id&&!known.has(item.id)){item.unavailable=true;item.id=null;}
 const landed=[...new Set([...chosen.values()].map(item=>item.id).filter(Boolean))];
 let proofs=new Map();
 try{if(landed.length)proofs=await catalogFilmIdentityProofs(env,landed,{lids:'many'});}
 catch(error){if(error?.code)throw error;throw failed('canonical_read_unavailable',error);}
 for(const item of chosen.values())if(item.id&&proofs.get(item.id)?.state!=='ok'){item.unavailable=true;item.id=null;}
 const readable=[...new Set([...chosen.values()].map(item=>item.id).filter(Boolean))];
 const identityIds=new Set();
 for(const item of chosen.values())if(item.id)for(const step of item.chain||[item.id])identityIds.add(step);
 const filmRevision=async ids=>{
  const map=new Map([...ids].map(id=>[id,null]));
  if(!map.size)return map;
  const rows=await chunked(db,[...ids],chunk=>many(db,"SELECT id,revision FROM canonical_revision WHERE kind='film' AND id IN (SELECT value FROM json_each(?))",[JSON.stringify(chunk)]));
  for(const row of rows)map.set(row.id,Number(row.revision));
  return map;
 };
 const sameMap=(left,right)=>{if(left.size!==right.size)return false;for(const [key,value] of left)if(right.get(key)!==value)return false;return true;};
 let revisionBefore;
 try{revisionBefore=await filmRevision(identityIds);}
 catch(error){throw failed('canonical_read_unavailable',error);}
 const projected=new Map();
 const seenHolder=new Map();
 const filmProof=new Map([...identityIds].map(id=>[id,hop.get(id)||null]));
 const memory=keep?castMemory(keep,proof.generation):{films:new Map(),holders:new Map()},at=Date.now();
 const fresh=entry=>!!entry&&at>=entry.at&&at-entry.at<CAST_MEMORY_TTL_MS;
 const readHolders=new Map(),selected=new Map(),stale=[];
 for(const id of readable){
  const held=memory.films.get(id);
  if(fresh(held)&&held.revision===revisionBefore.get(id))selected.set(id,held.list);
  else stale.push(id);
 }
 for(let from=0;from<stale.length;from+=CAST_FILMS_CHUNK){
  const chunk=stale.slice(from,from+CAST_FILMS_CHUNK);
  let rows;
  try{[rows]=await readBatch(db,[[CANONICAL_CAST_ROWS_SQL,[JSON.stringify(chunk)],'many']]);}
  catch(error){throw failed('canonical_read_unavailable',error);}
  if(rows.some(row=>Number(row.guard)===1))throw failed('canonical_read_unavailable');// the statement's mode guard row: the marker left 'canonical' after the opening proof
  const picked=canonicalCastSelection(rows,CAST_CAP+1);
  for(const id of chunk){const list=picked.get(id)||[];selected.set(id,list);memory.films.set(id,{revision:revisionBefore.get(id),at,list});}
 }
 const personRevisions=async ids=>{
  let rows;
  // The ids hold no id twice. Driving from the list reads two rows per Person; `id IN (json_each)` reads three.
  try{rows=await chunked(db,ids,chunk=>many(db,'SELECT r.id AS id,r.revision AS revision FROM json_each(?) u CROSS JOIN canonical_revision r ON r.kind=\'person\' AND r.id=u.value',[JSON.stringify(chunk)]));}
  catch(error){throw failed('canonical_read_unavailable',error);}
  return new Map(rows.map(row=>[row.id,Number(row.revision)]));
 };
 const holderIds=[...new Set([...selected.values()].flatMap(list=>list.map(item=>item.person_id)))];
 const holders=new Map();
 const kept=holderIds.filter(id=>fresh(memory.holders.get(id)));
 if(kept.length){
  const current=await personRevisions(kept);
  for(const id of kept){const entry=memory.holders.get(id);if((current.get(id)??null)===entry.revision)holders.set(id,entry);}
 }
 let missing=holderIds.filter(id=>!holders.has(id));
 // ADR 0334: a stored name answers for its Person; the rest is derived from the facts below.
 if(missing.length&&await personNameTablePresent(db)){
  for(let from=0;from<missing.length;from+=CAST_HOLDERS_CHUNK){
   let rows;
   try{[rows]=await readBatch(db,[[PERSON_STORED_HOLDERS_SQL,[JSON.stringify(missing.slice(from,from+CAST_HOLDERS_CHUNK))],'many']]);}
   catch(error){throw failed('canonical_read_unavailable',error);}
   for(const row of rows){
    let display;try{display=canonicalCreditName(row,declaredLanguage);}catch{throw failed('canonical_read_unavailable');}
    const entry={at,revision:row.holder_revision==null?null:Number(row.holder_revision),role_id:row.role_id,display:{name:display.name,original:display.original}};
    holders.set(row.person_id,entry);readHolders.set(row.person_id,entry);memory.holders.set(row.person_id,entry);
   }
  }
  missing=missing.filter(id=>!holders.has(id));
 }
 for(let from=0;from<missing.length;from+=CAST_HOLDERS_CHUNK){
  let rows;
  try{[rows]=await readBatch(db,[[CANONICAL_CAST_FACTS_SQL,[JSON.stringify(missing.slice(from,from+CAST_HOLDERS_CHUNK))],'many']]);rows=canonicalCastFacts(rows);}
  catch(error){throw failed('canonical_read_unavailable',error);}
  for(const row of rows){
   // Only the derived name is kept; facts that cannot be read stay as they are, so the projection refuses them as before.
   let display;try{display=canonicalCreditName({...row,name:null},declaredLanguage);}catch{display=null;}
   const entry={at,revision:row.holder_revision==null?null:Number(row.holder_revision),role_id:row.role_id,...(display?{display:{name:display.name,original:display.original}}:{name_facts:row.name_facts,original:row.original})};
   holders.set(row.person_id,entry);readHolders.set(row.person_id,entry);
   if(display)memory.holders.set(row.person_id,entry);
  }
 }
 for(const id of readable){
  const credits=[];
  for(const item of selected.get(id)||[]){
   const holder=holders.get(item.person_id);
   if(holder)credits.push({...item,role_id:holder.role_id,holder_revision:holder.revision,name:null,name_facts:holder.name_facts,original:holder.original,display:holder.display});
  }
  const view=projectCastRows(credits);
  for(const holder of view.holders){
   const prior=seenHolder.get(holder.id);
   if(prior&&(prior.revision!==holder.revision||prior.name!==holder.name))throw failed('canonical_read_unavailable');
   // A kept name was proved by the revision read above; only a name read now is read again at the end.
   if(readHolders.has(holder.id))seenHolder.set(holder.id,{revision:holder.revision,name:holder.name});
  }
  delete view.holders;
  projected.set(id,view);
 }
 if(seenHolder.size){
  const now=await personRevisions([...seenHolder.keys()]);
  for(const [person,prior] of seenHolder)if((now.get(person)??null)!==prior.revision)throw failed('canonical_read_unavailable');
 }
 if(filmProof.size){
  let nowHops;
  try{nowHops=await chunked(db,[...filmProof.keys()],chunk=>many(db,'SELECT from_id,to_film_id FROM film_redirect WHERE from_id IN (SELECT value FROM json_each(?))',[JSON.stringify(chunk)]));}
  catch(error){throw failed('canonical_read_unavailable',error);}
  const now=new Map(nowHops.map(row=>[row.from_id,row.to_film_id]));
  for(const [id,target] of filmProof)if((now.get(id)||null)!==target)throw failed('canonical_read_unavailable');
 }
 let revisionAfter,proofsAfter;
 try{
  revisionAfter=await filmRevision(identityIds);
  proofsAfter=readable.length?await catalogFilmIdentityProofs(env,readable,{lids:'many'}):new Map();
 }
 catch(error){if(error?.code)throw error;throw failed('canonical_read_unavailable',error);}
 if(!sameMap(revisionBefore,revisionAfter))throw failed('canonical_read_unavailable');
 for(const id of readable)if(proofsAfter.get(id)?.state!=='ok')throw failed('canonical_read_unavailable');
 if(external.size){
  let againClaims=[];
  try{againClaims=await chunked(db,[...new Set([...external.values()].map(item=>item.value))],chunk=>many(db,EXT_VALUE_SQL,[JSON.stringify(chunk)]));}
  catch(error){throw failed('canonical_read_unavailable',error);}
  const againBy=new Map();
  for(const row of againClaims){const key=row.scheme+'\u0000'+String(row.value);if(!againBy.has(key))againBy.set(key,[]);againBy.get(key).push(row);}
  for(const item of external.values()){
   const claim=identityClaim(againBy.get(item.scheme+'\u0000'+item.value)||[],item.scheme,item.value);
   if(claim.conflict||claim.filmId!==item.filmId)throw failed('canonical_read_unavailable');
  }
 }
 const again=await one(db,CAST_SQL);
 if(!again||again.mode!==proof.mode||again.generation!==proof.generation)throw failed('canonical_read_unavailable');
 const cast=new Map();
 for(const film of list){
  const item=chosen.get(String(film.id));
  if(!item||item.unavailable||!item.id){cast.set(String(film.id),{creditsUnavailable:true});continue;}
  const view=projected.get(item.id)||{directors:[],actors:[],creditsPartial:false,creditsUnnamed:0};
  cast.set(String(film.id),{directors:view.directors,actors:view.actors,creditsPartial:view.creditsPartial,creditsUnnamed:view.creditsUnnamed});
 }
 for(const [id,entry] of readHolders)memory.holders.set(id,entry);
 return {...fenced,cast};
}
export async function catalogCastStill(env,proof){
 if(!proof)return;
 const db=database(env);
 if(proof.kind==='standin'){
  if(!db)return;
  try{await one(db,CAST_SQL);}catch(error){if(absentTable(error))return;throw failed('canonical_read_unavailable',error);}
  throw failed('canonical_read_unavailable');
 }
 let row;
 try{row=await one(db,CAST_SQL);}catch(error){throw failed('canonical_read_unavailable',error);}
 if(!row||row.mode!==proof.mode||row.generation!==proof.generation)throw failed('canonical_read_unavailable');
}
export async function catalogPeopleFromD1(env,ids,gate){
 if(gate?.mode!=='d1')throw failed('canonical_read_not_authoritative');
 const db=database(env);
 if(!db)throw failed('film_person_unavailable');
 const wanted=[...new Set((ids||[]).map(String).filter(Boolean))];
 if(wanted.length>TITLE_READ_MAX_FILMS)throw failed('canonical_read_unavailable');
 const out={};
 if(wanted.length){
  const keys=[...new Set(wanted.map(id=>id.startsWith('person:')?id:'person:'+id))];
  const rows=[];
  const personMode=await one(db,`SELECT mode,generation FROM canonical_person_authority WHERE id=1`);
  const chunks=[];
  for(let at=0;at<keys.length;at+=TITLE_READ_CHUNK){
   const chunk=keys.slice(at,at+TITLE_READ_CHUNK);
   try{
    rows.push(...await many(db,PEOPLE_SQL,[JSON.stringify(chunk),chunk.length]));
    const canonicalRows=await many(db,PEOPLE_CANONICAL_SQL,[JSON.stringify(chunk)]);
    rows.push(...canonicalRows);
    chunks.push({chunk,canonicalRows});
   }
   catch(error){throw failed('canonical_read_unavailable',error);}
  }
  if(personMode?.mode==='canonical'){
   const holderProof=new Map();
   const same=(row,next)=>next&&next.holder===row.holder&&Number(next.revision??0)===Number(row.revision??0)&&(next.sig??'')===(row.sig??'')&&(next.name_facts??null)===(row.name_facts??null);
   try{
    for(const {chunk,canonicalRows} of chunks){
     const fence=await many(db,PEOPLE_FENCE_SQL,[JSON.stringify(chunk)]);
     const initial=new Map(canonicalRows.map(row=>[row.person_id,row]));
     const again=new Map(fence.map(row=>[row.person_id,row]));
     if(initial.size!==again.size)throw failed('canonical_read_unavailable');
     for(const [id,row] of initial){
      if(!same(row,again.get(id)))throw failed('canonical_read_unavailable');
      const prior=holderProof.get(row.holder);
      if(prior&&!same(prior,row))throw failed('canonical_read_unavailable');
      holderProof.set(row.holder,row);
     }
     for(const id of again.keys())if(!initial.has(id))throw failed('canonical_read_unavailable');
    }
   }
   catch(error){throw failed('canonical_read_unavailable',error);}
  }
  const accept=new Set(wanted);
  for(const row of rows){
   if(row.holder!=null||row.name_facts!=null){
    const role=String(row.person_id||'').startsWith('person:')?String(row.person_id).slice(7):String(row.person_id||'');
    if(!accept.has(role)&&!accept.has('person:'+role)&&!accept.has(row.person_id))continue;
    if(out[role])continue;
    let named;try{named=canonicalCreditName(row,declaredLanguage);}catch{throw failed('canonical_read_unavailable');}
    if(!named.accepted)continue;
    out[role]={name:named.accepted,status:dictionaryNameStatus(named.status),canonicalStatus:named.status,...(named.conflicts&&named.conflicts.length?{conflict:true}:{}),...(named.status==='owner'?{authority:'owner'}:{})};
    continue;
   }
   const role=row.role_id;
   if(!accept.has(role)&&!accept.has('person:'+role))continue;
   if(out[role])continue;
   const status=row.status==='reviewed'?'reviewed':'provisional';
   out[role]={name:row.value,status,...(row.authority?{authority:row.authority}:{})};
  }
  const again=await one(db,`SELECT mode,generation FROM canonical_person_authority WHERE id=1`);
  if(!personMode||!again||personMode.mode!==again.mode||personMode.generation!==again.generation)throw failed('canonical_read_unavailable');
 }
 await catalogReaderStill(env,gate);
 return out;
}

const IDENTITY_MEMBER_CAP=200;
const IDENTITY_FILM_CAP=200;
const sqlQuote=value=>"'"+String(value).replace(/'/g,"''")+"'";
// The same distinct-Film seek as FILM_IDS_SQL. One index seek per Film, not a GROUP BY over every source ordinal.
export const PERSON_FILM_SEEK=`WITH RECURSIVE f(id) AS (SELECT (SELECT MIN(film_id) FROM film_person_credit_record WHERE person_id=? AND role=? AND film_id>?) UNION ALL SELECT (SELECT MIN(film_id) FROM film_person_credit_record WHERE person_id=? AND role=? AND film_id>f.id) FROM f WHERE f.id IS NOT NULL LIMIT ?) SELECT id FROM f WHERE id IS NOT NULL`;
const PERSON_PROOF_SQL=`SELECT (SELECT mode FROM canonical_person_authority WHERE id=1) AS mode,(SELECT generation FROM canonical_person_authority WHERE id=1) AS generation,(SELECT revision FROM canonical_revision WHERE kind='person' AND id=?) AS revision,(SELECT group_concat(record_id,char(1)) FROM (SELECT record_id FROM person_record WHERE person_id=? ORDER BY record_id)) AS sig`;
async function personStamp(db,holder){
 const row=await one(db,PERSON_PROOF_SQL,[holder,holder]);
 if(!row||row.mode==null)throw failed('canonical_read_unavailable');
 return {mode:row.mode==='canonical'?'canonical':'legacy',generation:row.generation??0,revision:Number(row.revision??0),sig:row.sig??''};
}
export async function canonicalHolder(env,id){
 const resolved=await resolvePersonId(env,id);
 if(resolved.cycle||resolved.truncated)throw failed('canonical_read_unavailable');
 return {id:resolved.id,redirected:resolved.redirected};
}
// The canonical half of the retained D1 person identity route. The caller branches on canonical_person_authority.mode
// BEFORE this function: S7 reads the shadow in either mode, so a legacy proof is refused here and never reaches S7.
// A truncated membership is not an identity. A retired Film on the seek is reported, not dropped as if the list were complete.
function identityName(named){
 return {accepted:named?.status==='missing'?null:(named?.value??null),original:named?.original??null,status:named?.status??null,conflicts:named?.conflicts||[]};
}
async function identityS7(call){
 try{return await call();}
 catch(error){
  const code=error?.code||'';
  if(code==='person_filmography_noncanonical'||code==='person_read_invalid'||code==='person_redirect_unresolvable'||code==='canonical_read_unavailable')throw error;
  throw failed('canonical_read_unavailable');
 }
}
async function identityFilmsFromSeek(db,holder){
 const films={actor:[],director:[]};
 for(const role of ['actor','director']){
  const rows=await many(db,PERSON_FILM_SEEK,[holder,role,'',holder,role,IDENTITY_FILM_CAP+1]);
  if(rows.length>IDENTITY_FILM_CAP)return {films:null,filmCut:true,retired:[],limitations:['films_withheld']};
  films[role]=rows.map(row=>row.id);
 }
 const ids=[...new Set([...films.actor,...films.director])];
 const retired=ids.length?await many(db,`SELECT from_id,to_film_id FROM film_redirect WHERE from_id IN (SELECT value FROM json_each(?))`,[JSON.stringify(ids)]):[];
 if(!retired.length)return {films,filmCut:false,retired:[],limitations:[]};
 const dropped=new Set(retired.map(row=>row.from_id));
 return {films:{actor:films.actor.filter(id=>!dropped.has(id)),director:films.director.filter(id=>!dropped.has(id))},filmCut:false,retired,limitations:['retired_film_withheld']};
}
async function identityFilmsFromS7(env,id){
 const films={actor:[],director:[]};
 try{
  for(const role of ['actor','director']){
   let cursor=null;
   while(true){
    const page=await identityS7(()=>readPersonFilmography(env,{personId:id,role,limit:FILMOGRAPHY_MAX_LIMIT,cursor}));
    for(const film of page.films)films[role].push(film.filmId);
    if(films[role].length>IDENTITY_FILM_CAP)return {films:null,filmCut:true,retired:[],limitations:['films_withheld']};
    if(page.complete)break;
    if(!page.nextCursor)throw failed('canonical_read_unavailable');
    cursor=page.nextCursor;
   }
  }
  return {films,filmCut:false,retired:[],limitations:[]};
 }catch(error){
  if(error?.code==='person_filmography_noncanonical')return null;
  throw error;
 }
}
export async function canonicalPersonRead(env,id,proof){
 const db=database(env);
 if(!db)throw failed('film_person_unavailable');
 if(!proof||proof.mode!=='canonical')throw failed('canonical_read_unavailable');
 const before=proof;
 const holder=await canonicalHolder(env,id);
 const stamp=await personStamp(db,holder.id);
 if(stamp.mode!==before.mode||stamp.generation!==before.generation)throw failed('canonical_read_unavailable');
 const person=await identityS7(()=>readCanonicalPerson(env,id));
 if(!person.found){
  const again=await personStamp(db,holder.id);
  if(again.mode!==stamp.mode||again.generation!==stamp.generation||again.revision!==stamp.revision||again.sig!==stamp.sig)throw failed('canonical_read_unavailable');
  return {mode:'canonical',generation:before.generation,found:false,requestedId:id,id:holder.id,redirected:holder.redirected,stamp};
 }
 const memberCut=person.partial?.records===true;
 const members=memberCut?[]:person.records.map(row=>row.recordId);
 const limitations=[];
 let films={actor:[],director:[]},filmCut=false,retired=[];
 if(!memberCut){
  const traversed=await identityFilmsFromS7(env,id);
  const sought=traversed||await identityFilmsFromSeek(db,holder.id);
  films=sought.films;filmCut=sought.filmCut;retired=sought.retired;limitations.push(...sought.limitations);
 }else limitations.push('membership_truncated');
 const keysCut=person.partial?.externalIds===true;
 const keys=keysCut?[]:person.externalIds;
 const formerCut=person.partial?.formerIds===true;
 const again=await personStamp(db,holder.id);
 if(again.mode!==stamp.mode||again.generation!==stamp.generation||again.revision!==stamp.revision||again.sig!==stamp.sig)throw failed('canonical_read_unavailable');
 return {mode:'canonical',generation:before.generation,found:true,requestedId:id,id:person.id,redirected:person.redirected||person.id!==id,members,memberCut,films,filmCut,retired:retired.map(row=>({from:row.from_id,to:row.to_film_id})),limitations,name:identityName(person.name),keys,keysCut,formerIds:formerCut?[]:person.formerIds,formerCut,stamp};
}

const META_SQL=`SELECT f.id AS film_id,f.original_title AS original_title,m.year AS year,m.poster AS poster,m.url AS url,(SELECT d.value FROM film_dimension d WHERE d.film_id=f.id AND d.dimension='localization' AND d.status IN ('provisional','reviewed') AND d.value IS NOT NULL AND d.value<>'' ORDER BY CASE d.status WHEN 'reviewed' THEN 0 ELSE 1 END LIMIT 1) AS title FROM film f LEFT JOIN film_metadata m ON m.film_id=f.id WHERE f.id IN (SELECT value FROM json_each(?)) LIMIT ?`;
// AIR-519: the same Film membership as META_SQL (a row per existing film of the chunk) without the localized title, the metadata join or their text,
// for a reader that needs only the identity verdict (the footer's Letterboxd-to-TMDB bridge).
const IDENTITY_SQL=`SELECT f.id AS film_id FROM film f WHERE f.id IN (SELECT value FROM json_each(?)) LIMIT ?`;
const EXT_FILM_SQL=`SELECT film_id,scheme,value,trusted,conflicting FROM film_external_id WHERE scheme IN ('tmdb','letterboxd') AND film_id IN (SELECT value FROM json_each(?))`;
const EXT_VALUE_SQL=`SELECT film_id,scheme,value,trusted,conflicting FROM film_external_id WHERE scheme IN ('tmdb','letterboxd') AND value IN (SELECT value FROM json_each(?))`;
// Letterboxd values of every Film that holds a TMDB claim for one of the given movie ids. A lid is returned only as a trusted, non-conflicting `letterboxd` claim (ADR 0241 decision 10). The lookup is the scheme/value index. It does not scan admissions or `film_alias`.
const CLAIM_SOURCE_SQL=`SELECT tmdb.film_id AS film_id, lid.value AS lid FROM film_external_id tmdb LEFT JOIN film_external_id lid ON lid.film_id=tmdb.film_id AND lid.scheme='letterboxd' AND lid.trusted=1 AND lid.conflicting=0 WHERE tmdb.scheme='tmdb' AND tmdb.value IN (SELECT value FROM json_each(?))`;
// A physical Film id is an admission id only in the two spellings catalogMetadataFromD1 already resolves: film:tmdb:<n> and film:tmdb_<n>.
function claimAdmissionId(filmId){
 if(typeof filmId!=='string'||!filmId.startsWith('film:'))return null;
 const rest=filmId.slice(5);
 if(/^tmdb:\d+$/.test(rest))return 'tmdb_'+rest.slice(5);
 if(/^tmdb_\d+$/.test(rest))return rest;
 return null;
}
// Physical TMDB admission ids of every Film that holds a TMDB claim for one of the given movie ids, plus that Film's trusted, non-conflicting Letterboxd claim when it has one. An untrusted, conflicting or alias-only lid is not a source id. The caller passes the gate it already opened. This read checks that gate before and after the lookup.
export async function catalogClaimSourceIds(env,tmdbValues,gate){
 if(gate?.mode!=='d1')throw failed('canonical_read_not_authoritative');
 await catalogReaderStill(env,gate);
 const values=[...new Set((tmdbValues||[]).map(String))].filter(id=>/^[1-9]\d{0,11}$/.test(id));
 if(!values.length)return [];
 const db=database(env);
 if(!db)throw failed('film_person_unavailable');
 const out=[];
 try{
  for(let at=0;at<values.length;at+=TITLE_READ_CHUNK){
   const chunk=values.slice(at,at+TITLE_READ_CHUNK);
   for(const row of await many(db,CLAIM_SOURCE_SQL,[JSON.stringify(chunk)])){
    const physical=claimAdmissionId(row?.film_id);
    if(physical)out.push(physical);
    if(row?.lid!=null&&row.lid!=='')out.push(String(row.lid));
   }
  }
 }catch(error){throw failed('canonical_read_unavailable',error);}
 await catalogReaderStill(env,gate);
 return [...new Set(out)];
}
// Same rule as catalogCanonicalFilmFromD1: ALL claims of the scheme (and of the typed value when given) are
// assessed; any claim that is not the one owner's trusted, non-conflicting row is a conflict. Untrusted or
// conflicting rows are not ignored.
function identityClaim(rows,scheme,value){
 const pool=(rows||[]).filter(row=>row.scheme===scheme&&(value==null||String(row.value)===String(value)));
 const isOwn=row=>Number(row.trusted)===1&&Number(row.conflicting)===0;
 if(value!=null){
  const owner=pool.find(isOwn)?.film_id??null;
  if(pool.some(row=>!(isOwn(row)&&row.film_id===owner)))return {value:null,conflict:true,filmId:null};
  if(owner==null)return {value:null,conflict:false,filmId:null};
  return {value:String(value),conflict:false,filmId:owner};
 }
 const owner=pool.find(isOwn);
 const ownerVal=owner?.value??null,ownerFilm=owner?.film_id??null;
 if(pool.some(row=>!(isOwn(row)&&String(row.value)===String(ownerVal)&&row.film_id===ownerFilm)))return {value:null,conflict:true,filmId:null};
 if(ownerVal==null)return {value:null,conflict:false,filmId:null};
 return {value:String(ownerVal),conflict:false,filmId:ownerFilm};
}

// Slice 3 (AIR-499): metadata.json consumers of the film page, Finds and ratings labels. Bounded SELECTs of the requested ids
// (chunks of TITLE_READ_CHUNK); missing optional poster/title/year is an empty field, not a read error. TMDB is the Film's
// identity claim (every stored tmdb / letterboxd row for that value is assessed; any non-owner claim is a conflict) — never
// inferred from a title. A conflict sets identityBlocked:true with tmdbId null so catalogLidTmdb cannot restore the lid
// from watchlist/programme; a missing TMDB claim is tmdbId null without that flag.
// `options.identityOnly` (AIR-519): every record keeps only id, tmdbId and identityBlocked, with the same verdicts; films are selected with IDENTITY_SQL.
export async function catalogMetadataFromD1(env,ids,gate,options={}){
 if(gate?.mode!=='d1')throw failed('canonical_read_not_authoritative');
 const db=database(env);
 if(!db)throw failed('film_person_unavailable');
 const wanted=[...new Set((ids||[]).map(String).filter(Boolean))];
 if(wanted.length>TITLE_READ_MAX_FILMS)throw failed('canonical_read_unavailable');
 const out={};
 if(!wanted.length){await catalogReaderStill(env,gate);return out;}
 const keys=[];
 for(const id of wanted){
  keys.push('film:'+id);
  const tmdb=/^tmdb_(\d+)$/.exec(id);
  if(tmdb)keys.push('film:tmdb:'+tmdb[1]);
 }
 const unique=[...new Set(keys)];
 const films=[],externals=[],identityOnly=options?.identityOnly===true,FILM_SQL=identityOnly?IDENTITY_SQL:META_SQL;
 let retiredHistory;
 try{
  for(let at=0;at<unique.length;at+=TITLE_READ_CHUNK){
   const chunk=unique.slice(at,at+TITLE_READ_CHUNK);
   films.push(...await many(db,FILM_SQL,[JSON.stringify(chunk),chunk.length]));
   externals.push(...await many(db,EXT_FILM_SQL,[JSON.stringify(chunk)]));
  }
  const extra=[];
  const values=[...wanted];
  for(const id of wanted){const tmdb=/^tmdb_(\d+)$/.exec(id);if(tmdb)values.push(tmdb[1]);}
  for(const row of externals)if(row.value!=null)values.push(String(row.value));
  const valueKeys=[...new Set(values)];
  for(let at=0;at<valueKeys.length;at+=TITLE_READ_CHUNK){
   const chunk=valueKeys.slice(at,at+TITLE_READ_CHUNK);
   extra.push(...await many(db,EXT_VALUE_SQL,[JSON.stringify(chunk)]));
  }
  const asked=new Set(unique),missing=[...new Set(extra.map(row=>row.film_id).filter(id=>!asked.has(id)))];
  externals.push(...extra);
  for(let at=0;at<missing.length;at+=TITLE_READ_CHUNK){
   const chunk=missing.slice(at,at+TITLE_READ_CHUNK);
   films.push(...await many(db,FILM_SQL,[JSON.stringify(chunk),chunk.length]));
   externals.push(...await many(db,EXT_FILM_SQL,[JSON.stringify(chunk)]));
  }
  retiredHistory=await retiredHistoryValues(db,externals);
 }catch(error){throw failed('canonical_read_unavailable',error);}
 const byFilm=new Map();
 for(const row of films)byFilm.set(row.film_id,row);
 const extByFilm=new Map();
 for(const row of externals){if(!extByFilm.has(row.film_id))extByFilm.set(row.film_id,[]);extByFilm.get(row.film_id).push(row);}
 // AIR-519: the claims of one typed value, in the order the rows were read. identityClaim keeps only the rows of its scheme and value, so handing it
 // that group gives the same verdict as the whole list. Scanning every external row once per requested id was quadratic: tens of seconds of CPU on
 // the real catalogue, which kept the footer's large objects alive long enough for overlapping requests to exceed the Worker memory limit.
 // `film_alias` is never consulted: a `letterboxd_short_code` is not a lid claim (ADR 0241 decision 10). The `film:<id>` row is a physical Film, not a verified lid.
 const byValue=new Map();
 for(const row of externals){const key=row.scheme+'\u0000'+String(row.value);if(!byValue.has(key))byValue.set(key,[]);byValue.get(key).push(row);}
 const claimOf=(scheme,value)=>identityClaim(byValue.get(scheme+'\u0000'+String(value))||[],scheme,value);
 for(const id of wanted){
  const own='film:'+id,tmdb=/^tmdb_(\d+)$/.exec(id),spelled=tmdb?'film:tmdb:'+tmdb[1]:null;
  let filmId=byFilm.has(own)?own:(spelled&&byFilm.has(spelled)?spelled:null);
  if(!filmId){
   const lid=claimOf('letterboxd',id);
   if(lid.conflict){
    out[id]=identityOnly?{id,tmdbId:null,identityBlocked:true}:{id,tmdbId:null,identityBlocked:true,poster:null,year:null,url:null,title:null,original:null};
    continue;
   }
   if(lid.filmId&&byFilm.has(lid.filmId))filmId=lid.filmId;
   else if(tmdb){
    const claim=claimOf('tmdb',tmdb[1]);
    if(claim.conflict){
     out[id]=identityOnly?{id,tmdbId:null,identityBlocked:true}:{id,tmdbId:null,identityBlocked:true,poster:null,year:null,url:null,title:null,original:null};
     continue;
    }
    if(claim.filmId&&byFilm.has(claim.filmId))filmId=claim.filmId;
   }
  }
  if(!filmId)continue;
  const row=byFilm.get(filmId),ext=extByFilm.get(filmId)||[];
  const tmdbLocal=identityClaim(ext.filter(item=>!isRetiredHistoryClaim(item,retiredHistory)),'tmdb');
  const tmdbClaim=tmdbLocal.conflict||tmdbLocal.value==null?tmdbLocal:claimOf('tmdb',tmdbLocal.value);
  const lidLocal=identityClaim(ext,'letterboxd');
  const lidClaim=lidLocal.conflict||lidLocal.value==null?lidLocal:claimOf('letterboxd',lidLocal.value);
  const tmdbId=tmdbClaim.conflict||tmdbClaim.value==null?null:tmdbClaim.value;
  let record;
  if(identityOnly)record={id,tmdbId};
  else{
   const original=typeof row.original_title==='string'&&row.original_title?row.original_title:null;
   const title=typeof row.title==='string'&&row.title?row.title:original;
   record={id,tmdbId,poster:row.poster??null,year:row.year??null,url:row.url??null,title,original};
  }
  if(tmdbClaim.conflict||lidClaim.conflict)record.identityBlocked=true;
  out[id]=record;
  if(options.resolvedFilmIds instanceof Map)options.resolvedFilmIds.set(id,filmId);
  if(lidClaim.value&&lidClaim.value!==id){
   out[lidClaim.value]={...record,id:lidClaim.value};
   if(options.resolvedFilmIds instanceof Map)options.resolvedFilmIds.set(lidClaim.value,filmId);
  }
 }
 await catalogReaderStill(env,gate);
 return out;
}

// AIR-697. The canonical facts of the Watchlist members an EPG run scans with, set-wise by `film.id` (set statements per chunk of TITLE_READ_CHUNK ids, never one per member).
// Identity is the verified bridge's rule: one trusted, non-conflicting owner of the Letterboxd id that is no redirect source; its one movie claim, unshared and not retired. A conflicting claim
// is `blocked`; a member with no proven Film has no entry. `title` is the display localization; the other search titles are the caller's read (this identity module reads no alias). Cast is not read: the read routes overlay it.
// -> Map lid -> {blocked:true}|{filmId,tmdbId,tmdbTv,title,original,year,runtime,synopsis,poster,genres}
const MEMBER_EXT_SQL="SELECT film_id,scheme,value,trusted,conflicting FROM film_external_id WHERE scheme IN ('tmdb','tmdb_tv','letterboxd') AND film_id IN (SELECT value FROM json_each(?))";
const MEMBER_TV_SQL="SELECT film_id,scheme,value,trusted,conflicting FROM film_external_id WHERE scheme='tmdb_tv' AND value IN (SELECT value FROM json_each(?))";
const MEMBER_REDIRECT_SQL='SELECT from_id FROM film_redirect WHERE from_id IN (SELECT value FROM json_each(?))';
const MEMBER_FACTS_SQL=`SELECT f.id AS film_id,f.original_title AS original_title,m.year AS year,m.runtime AS runtime,m.synopsis AS synopsis,m.poster AS poster,m.genres_json AS genres_json,(SELECT d.value FROM film_dimension d WHERE d.film_id=f.id AND d.dimension='localization' AND d.status IN ('provisional','reviewed') AND d.value IS NOT NULL AND d.value<>'' ORDER BY CASE d.status WHEN 'reviewed' THEN 0 ELSE 1 END LIMIT 1) AS title FROM film f LEFT JOIN film_metadata m ON m.film_id=f.id WHERE f.id IN (SELECT value FROM json_each(?))`;
export async function catalogWatchlistFactsFromD1(env,lids,gate){
 if(gate?.mode!=='d1')throw failed('canonical_read_not_authoritative');
 const db=database(env);
 if(!db)throw failed('film_person_unavailable');
 const wanted=[...new Set((lids||[]).map(String).filter(Boolean))];
 if(wanted.length>TITLE_READ_MAX_FILMS)throw failed('canonical_read_unavailable');
 const out=new Map();
 const read=async(sql,values)=>{
  const rows=[];
  for(let at=0;at<values.length;at+=TITLE_READ_CHUNK)rows.push(...await many(db,sql,[JSON.stringify(values.slice(at,at+TITLE_READ_CHUNK))]));
  return rows;
 };
 const group=rows=>{const map=new Map();for(const row of rows){if(!map.has(row.film_id))map.set(row.film_id,[]);map.get(row.film_id).push(row);}return map;};
 try{
  const lidRows=await read(EXT_VALUE_SQL,wanted),owners=new Map();
  for(const lid of wanted){
   const claim=identityClaim(lidRows,'letterboxd',lid);
   if(claim.conflict)out.set(lid,{blocked:true});
   else if(claim.filmId)owners.set(lid,claim.filmId);
  }
  const redirected=new Set((await read(MEMBER_REDIRECT_SQL,[...new Set(owners.values())])).map(row=>row.from_id));
  const proven=[...owners].filter(([,filmId])=>!redirected.has(filmId)),filmIds=[...new Set(proven.map(([,filmId])=>filmId))];
  const claims=group(await read(MEMBER_EXT_SQL,filmIds));
  const movies=[...new Set([...claims.values()].flat().filter(row=>row.scheme==='tmdb').map(row=>String(row.value)))];
  const movieRows=await read(EXT_VALUE_SQL,movies);
  const series=await read(MEMBER_TV_SQL,[...new Set([...claims.values()].flat().filter(row=>row.scheme==='tmdb_tv').map(row=>String(row.value)))]);
  const retired=new Set((await read(RETIRED_MOVIES_SQL,movies)).map(row=>String(row.movie_id)));
  const facts=group(await read(MEMBER_FACTS_SQL,filmIds));
  const text=value=>typeof value==='string'&&value?value:null,integer=value=>Number.isInteger(value)?value:null;
  for(const [lid,filmId] of proven){
   const row=facts.get(filmId)?.[0],own=claims.get(filmId)||[];
   if(!row)continue;
   const lidLocal=identityClaim(own,'letterboxd'),local=identityClaim(own.filter(item=>!isRetiredHistoryClaim(item,retired)),'tmdb'),movie=local.value==null?local:identityClaim(movieRows,'tmdb',local.value);
   if(lidLocal.conflict||local.conflict||movie.conflict){out.set(lid,{blocked:true});continue;}
   const tmdbId=movie.value!=null&&!retired.has(movie.value)?movie.value:null;
   // The TV id of a Film with no movie id: its one trusted `tmdb_tv` claim, unshared. It is never written into the movie id.
   const tvLocal=identityClaim(own,'tmdb_tv'),tmdbTv=tmdbId==null&&tvLocal.value!=null&&!identityClaim(series,'tmdb_tv',tvLocal.value).conflict?tvLocal.value:null;
   let genres=[];
   try{const parsed=JSON.parse(row.genres_json||'[]');if(Array.isArray(parsed))genres=parsed.filter(genre=>typeof genre==='string'&&genre);}catch{genres=[];}
   out.set(lid,{filmId,title:text(row.title),tmdbId,tmdbTv,
    original:text(row.original_title),year:integer(row.year),runtime:integer(row.runtime),synopsis:text(row.synopsis),poster:text(row.poster),genres});
  }
 }catch(error){throw failed('canonical_read_unavailable',error);}
 await catalogReaderStill(env,gate);
 return out;
}

// Rich text for Films already chosen by one identity resolution. The film ids are that resolution's physical rows. This SELECT does not read claims and does not decide identity.
export async function catalogMetadataTextByFilmId(env,filmIds,gate){
 if(gate?.mode!=='d1')throw failed('canonical_read_not_authoritative');
 const db=database(env);
 if(!db)throw failed('film_person_unavailable');
 const wanted=[...new Set((filmIds||[]).map(String).filter(Boolean))];
 if(wanted.length>TITLE_READ_MAX_FILMS)throw failed('canonical_read_unavailable');
 const out=new Map();
 try{
  for(let at=0;at<wanted.length;at+=TITLE_READ_CHUNK){
   const chunk=wanted.slice(at,at+TITLE_READ_CHUNK);
   for(const row of await many(db,META_SQL,[JSON.stringify(chunk),chunk.length])){
    const original=typeof row.original_title==='string'&&row.original_title?row.original_title:null;
    const title=typeof row.title==='string'&&row.title?row.title:original;
    out.set(row.film_id,{poster:row.poster??null,year:row.year??null,url:row.url??null,title,original});
   }
  }
 }catch(error){throw failed('canonical_read_unavailable',error);}
 await catalogReaderStill(env,gate);
 return out;
}

// The remaining-readers registry (AIR-374 P4): every reader or writer of a former mutable canonical R2 mirror (titles.json, people.json, metadata.json) and every named exception
// (owner decision 4: what stays R2 after `open`). `class` is 'freeze' (the mirror is frozen at open and the reader must read D1: moved:false is still open work) or 'exception'
// (stays as it is: an independent mirror, an input artifact, an immutable source or receipt, view-index prediction retention). Plain data, no imports: the computed handoff readiness
// (P6) consumes it. `moved:true` means the reader is marker-gated and reads D1 at open (proved by tests/canonical-catalog-titles.mjs, tests/canonical-catalog-metadata.mjs, tests/canonical-admin-dictionaries.mjs, tests/canonical-footer-export.mjs or tests/catalog-film.mjs).
// AIR-819 (ADR 0244, node D8d1): the ordinary readers have no R2 arm left. The rows keep the former object names because the readiness check addresses them by name. tests/canonical-catalog-titles.mjs pins every remaining code line that
// names a mirror object (the writers' own read-modify-write, owned by AIR-820), and tests/get-write-audit.mjs proves that no read route, page or MCP read tool reads one.
export const CANONICAL_READER_REGISTRY=[
 {name:'/api/d1/* catalog routes',file:'src/catalog-d1.js',class:'freeze',moved:true},
 {name:'GET /api/programme titles.json',file:'src/worker.js',class:'freeze',moved:true},
 {name:'GET /api/watchlist titles.json',file:'src/worker.js',class:'freeze',moved:true},
 {name:'POST /api/started film identity (was metadata.json and programme.json)',file:'src/worker.js',class:'freeze',moved:true},
 {name:'catalog available route metadata.json',file:'src/worker.js',class:'freeze',moved:true},
 {name:'GET /api/events film titles (AIR-721, presentation only)',file:'src/worker.js',class:'freeze',moved:true},
 {name:'ratingsFilmLabels canonical display title',file:'src/ratings-film-labels.js',class:'freeze',moved:true},
 {name:'metadataSync titles.json, people.json and metadata.json working set (writer)',file:'src/worker.js',class:'freeze',moved:true},
 {name:'epgSync title and people localization (writer of titles.json, people.json)',file:'src/worker.js',class:'freeze',moved:true},
 {name:'admin limb titles.json and people.json',file:'src/admin/limbo.js',class:'freeze',moved:true},
 {name:'admin health source list titles.json and people.json',file:'src/admin/health.js',class:'freeze',moved:true},
 {name:'footer metadata.json',file:'src/enrichment.js',class:'freeze',moved:true},
 {name:'migration export of the mirrors (group global)',file:'src/enrichment.js',class:'freeze',moved:true},
 {name:'metadata cache mirror object of the D1 metadata cache',file:'src/metadata-cache.js',class:'exception',moved:false},
 {name:'programme.json and watchlist.json (independent EPG mirrors)',file:'src/worker.js',class:'exception',moved:false},
 {name:'view-index.json prediction retention',file:'src/enrichment.js',class:'exception',moved:false},
 {name:'immutable sources, receipts and input artifacts',file:'src/worker.js',class:'exception',moved:false},
];
