// AIR-1190, ADR 0305 (amendment of 2026-12-26): the owner replaces the TMDB movie id of a Film whose TMDB core part stopped as not found. `film.id` does not change; the old id stays as the untrusted `tmdb_dead` row.
// The owner's choice is the proof: the similarity check of the automatic path only warns here. Every refusal writes nothing. Nothing is looked up on Letterboxd and TV records are never written.
import {readProductionCountries} from './film-tmdb-detail.js';
import {database,failed,many,one} from './film-person-authority.js';
import {fenced} from './canonical-mutations.js';
import {displayTitles} from './canonical-read-model.js';
import {fetchTmdbIdentity} from './catalog-enrichment-sources.js';
import {FREE_SQL,freeParams,writeSuccessor,storedIdentity,comparable} from './catalog-enrichment-dead-tmdb.js';
import {removedFilmIds} from './film-removal.js';

const TMDB_ID=/^[1-9]\d{0,11}$/;
const FILM_ID=/^film:[^\s]{1,190}$/;
// A stop says nothing about an id the Film took after it: while the `anchor_changed` signal of an id change is unconsumed (under a pause, for as long as the pause lasts) the row still says «stopped», so the Film is not.
const STOPPED_SQL="SELECT failures FROM catalog_enrichment_state s WHERE s.film_id=? AND s.part='core' AND s.source='tmdb' AND s.slot=0 AND s.status='needs_attention' AND s.reason='not_found_stopped' AND NOT EXISTS (SELECT 1 FROM enrichment_signal g WHERE g.kind='anchor_changed' AND g.subject=s.film_id AND g.acked_version<g.version)";
const RETIRED_MOVIE_SQL="EXISTS (SELECT 1 FROM tmdb_retirement_decision r WHERE r.movie_id=? AND r.kind='retire' AND NOT EXISTS (SELECT 1 FROM tmdb_retirement_decision s WHERE s.supersedes_seq=r.seq))";

// A bare id is a movie id. A themoviedb.org address says what it is. -> {id} | {reason:'bad_input'|'series'}
export function parseTmdbInput(input){
 const text=String(input??'').trim();
 if(TMDB_ID.test(text))return {id:text};
 const match=/^(?:https?:\/\/)?(?:www\.)?themoviedb\.org\/(movie|tv)\/([1-9]\d{0,11})(?:-[^/?#\s]*)?(?:[/?#]\S*)?$/i.exec(text);
 if(!match)return {reason:'bad_input'};
 return match[1].toLowerCase()==='tv'?{reason:'series'}:{id:match[2]};
}

// A Letterboxd import chunk that holds this id and has no receipt yet: its sealing batch asserts the admission row under that id, so moving the row would leave the chunk unsealable for good. Binds the movie id.
const OPEN_IMPORT_SQL="EXISTS (SELECT 1 FROM personal_import_chunk_item i WHERE i.tmdb=? AND i.state<>'conflict' AND NOT EXISTS (SELECT 1 FROM personal_import_receipt r WHERE r.archive_sha256=i.archive_sha256 AND r.chunk_no=i.chunk_no))";
// The claims that are not "one trusted movie id" or that another record depends on. A Letterboxd claim, an owner-confirmed identity and a rated admission record of this id do not block (owner's choices of 2026-12-26).
async function outsideScope(db,filmId,tmdbId){
 const claims=await many(db,"SELECT scheme,value,trusted,conflicting FROM film_external_id WHERE film_id=? AND scheme IN ('tmdb','tmdb_tv')",[filmId]);
 if(claims.length!==1||claims[0].scheme!=='tmdb'||claims[0].value!==tmdbId||Number(claims[0].trusted)!==1||Number(claims[0].conflicting)!==0)return 'claims_not_single';
 const film=await one(db,'SELECT canonical_identity FROM film WHERE id=?',[filmId]);
 if(film?.canonical_identity!=null&&film.canonical_identity!=='tmdb:'+tmdbId)return 'canonical_identity_differs';
 if(await one(db,'SELECT 1 AS x FROM tmdb_retirement_decision WHERE film_id=? LIMIT 1',[filmId]))return 'owner_retirement';
 if(await one(db,'SELECT 1 AS x FROM film_rated_admission WHERE film_id=? AND tmdb<>?',[filmId,tmdbId]))return 'rated_admission_differs';
 if(await one(db,'SELECT 1 AS x WHERE '+OPEN_IMPORT_SQL,[tmdbId]))return 'import_in_progress';
 return null;
}
// The same facts asserted inside the write batch, with the stop itself.
const heldGuard=(filmId,tmdbId)=>({sql:"EXISTS ("+STOPPED_SQL+") AND EXISTS (SELECT 1 FROM film_external_id WHERE film_id=? AND scheme='tmdb' AND value=? AND trusted=1 AND conflicting=0) AND NOT EXISTS (SELECT 1 FROM film_external_id WHERE film_id=? AND scheme IN ('tmdb','tmdb_tv') AND NOT (scheme='tmdb' AND value=?)) AND NOT EXISTS (SELECT 1 FROM film WHERE id=? AND canonical_identity IS NOT NULL AND canonical_identity<>?) AND NOT EXISTS (SELECT 1 FROM tmdb_retirement_decision WHERE film_id=?) AND NOT EXISTS (SELECT 1 FROM film_rated_admission WHERE film_id=? AND tmdb<>?) AND NOT "+OPEN_IMPORT_SQL,
 params:[filmId,filmId,tmdbId,filmId,tmdbId,filmId,'tmdb:'+tmdbId,filmId,filmId,tmdbId,tmdbId]});
// The rated admission record names the movie id a second time (unique), and its schema holds `receipt_film_key` = 'tmdb_<id>': both move with the claim in the same batch, which asserts that none of this Film is left under another id.
const admissionMove=(filmId,from,to,at)=>[
 ['UPDATE film_rated_admission SET tmdb=?,receipt_film_key=?,updated_at=? WHERE film_id=? AND tmdb=?',[to,'tmdb_'+to,at,filmId,from]],
 [fenced.assertSql('NOT EXISTS (SELECT 1 FROM film_rated_admission WHERE film_id=? AND tmdb<>?)'),[filmId,to]]];

// The read of the card. No write, no upstream call. -> {state:'none'} | {state:'stopped'|'blocked', tmdbId, failures, reason?}
export async function readTmdbReplace(env,filmId){
 if(!FILM_ID.test(String(filmId)))throw failed('film_person_invalid');
 const db=database(env);
 const stopped=await one(db,STOPPED_SQL,[filmId]);
 if(!stopped)return {state:'none'};
 // ADR 0311: a removed Film offers no other id; its restore brings the card back.
 if((await removedFilmIds(env,[filmId])).has(filmId))return {state:'none'};
 const claim=(await many(db,"SELECT value FROM film_external_id WHERE film_id=? AND scheme='tmdb' AND trusted=1 AND conflicting=0",[filmId]))[0];
 if(!claim)return {state:'none'};
 const tmdbId=String(claim.value),reason=await outsideScope(db,filmId,tmdbId);
 return {state:reason?'blocked':'stopped',tmdbId,failures:Number(stopped.failures),...(reason?{reason}:{})};
}

async function label(env,db,filmId){
 const row=await one(db,'SELECT original_title,(SELECT year FROM film_metadata WHERE film_id=film.id) AS year FROM film WHERE id=?',[filmId]);
 let title=null;
 try{title=(await displayTitles(env,[filmId])).titles.get(filmId)?.value??null;}catch{/* the original title is shown */}
 return {filmId,title:title||row?.original_title||'без названия',year:row?.year??null};
}
const refused=(reason,extra={})=>({result:'refused',reason,...extra});

// Every check before a write, the same for the preview and the replacement. -> {refusal} | {from,to,identity}
async function candidate(env,{filmId,to,coordinator,fetchImpl}){
 const db=database(env),state=await readTmdbReplace(env,filmId);
 if(state.state==='none')return {refusal:refused('changed')};
 if(state.state==='blocked')return {refusal:refused('unavailable_for_film',{why:state.reason})};
 const from=state.tmdbId;
 if(to===from)return {refusal:refused('same_id')};
 if(await one(db,"SELECT 1 AS x WHERE EXISTS (SELECT 1 FROM film_external_id WHERE scheme='tmdb_dead' AND value=?) OR "+RETIRED_MOVIE_SQL,[to,to]))return {refusal:refused('removed_id')};
 if(!await one(db,'SELECT 1 AS x WHERE '+FREE_SQL,freeParams(to))){
  const holder=(await one(db,"SELECT film_id FROM film_external_id WHERE scheme='tmdb' AND value=? ORDER BY trusted DESC,film_id LIMIT 1",[to]))?.film_id
   ??(await one(db,'SELECT to_film_id FROM film_redirect WHERE from_id=?',['film:tmdb:'+to]))?.to_film_id??'film:tmdb:'+to;
  return {refusal:refused('taken',{other:await label(env,db,holder)})};
 }
 // another Film's admission record holds the id (unique), even without a claim of it
 const admitted=await one(db,'SELECT film_id FROM film_rated_admission WHERE tmdb=? AND film_id<>?',[to,filmId]);
 if(admitted)return {refusal:refused('taken',{other:await label(env,db,admitted.film_id)})};
 const identity=await fetchTmdbIdentity(env,{id:to,coordinator,fetchImpl});
 // only TMDB's own «not found» is called that; an outage, a limit or an unreadable answer is «try later»
 if(identity.status!=='ok')return {refusal:refused(identity.reason==='not_found'?'not_found':'tmdb_unavailable',{to})};
 return {from,to,identity};
}

const verdict=(known,same)=>known?(same?'same':'differs'):'unknown';
export async function previewTmdbReplace(env,filmId,{input,coordinator=null,fetchImpl=fetch}){
 const parsed=parseTmdbInput(input);
 if(!parsed.id)return refused(parsed.reason);
 const db=database(env);
 const revision=Number((await one(db,"SELECT revision FROM canonical_revision WHERE kind='film' AND id=?",[filmId]))?.revision??0);
 const found=await candidate(env,{filmId,to:parsed.id,coordinator,fetchImpl});
 if(found.refusal)return found.refusal;
 const {identity}=found,stored=await storedIdentity(db,filmId),own=await label(env,db,filmId);
 const film=await one(db,'SELECT original_title,(SELECT payload_json FROM film_metadata WHERE film_id=film.id) AS payload FROM film WHERE id=?',[filmId]);
 let poster=null;
 try{const value=JSON.parse(film?.payload||'null')?.poster;if(typeof value==='string'&&value.startsWith('https://'))poster=value;}catch{/* no stored poster */}
 const director=(await many(db,"SELECT (SELECT a.value FROM person_alias a WHERE a.person_id=c.person_id ORDER BY a.value LIMIT 1) AS name FROM film_person_credit c WHERE c.film_id=? AND c.role='director' ORDER BY c.ordinal LIMIT 3",[filmId])).map(row=>row.name).filter(Boolean);
 const directorsKnown=director.length>0&&identity.summary.directors.length>0;
 const sameDirector=identity.people.some(person=>stored.ids.has(person.id)||person.names.some(name=>stored.names.has(comparable(name))));
 return {result:'found',from:found.from,to:found.to,revision,
  current:{countries:await readProductionCountries(env,filmId),title:own.title,original:film?.original_title??null,year:stored.year||null,directors:director,poster},
  found:identity.summary,
  match:{title:verdict(stored.titles.size>0,identity.titles.some(value=>stored.titles.has(comparable(value)))),
   year:verdict(stored.year&&identity.year,Math.abs(stored.year-identity.year)<=1),
   director:verdict(directorsKnown,sameDirector)},
  ownerHeld:!!await one(db,"SELECT 1 AS x FROM film_dimension WHERE film_id=? AND dimension='identity' AND (status='reviewed' OR COALESCE(authority,'')='owner')",[filmId])};
}

// `from` and `revision` are what the owner saw: a Film that changed since is refused and nothing is written.
export async function replaceTmdbId(env,filmId,{from,to,revision,coordinator=null,fetchImpl=fetch,now=()=>new Date().toISOString()}){
 if(!TMDB_ID.test(String(from))||!TMDB_ID.test(String(to))||!Number.isInteger(revision)||revision<0)throw failed('film_person_invalid');
 const found=await candidate(env,{filmId,to:String(to),coordinator,fetchImpl});
 if(found.refusal)return found.refusal;
 if(found.from!==String(from))return refused('changed');
 const db=database(env),at=now();
 const contractVersion=(await one(db,'SELECT contract_version FROM film WHERE id=?',[filmId]))?.contract_version;
 try{
  await writeSuccessor(env,{filmId,from:found.from,to:found.to,contractVersion,now:at,expectedRevision:revision,source:'owner_tmdb_choice',proof:{adr:'0305',observedAt:at},
   guards:[{sql:FREE_SQL,params:freeParams(found.to)},{sql:'NOT '+RETIRED_MOVIE_SQL,params:[found.to]},{sql:'NOT EXISTS (SELECT 1 FROM film_rated_admission WHERE tmdb=?)',params:[found.to]},heldGuard(filmId,found.from)],
   evidence:admissionMove(filmId,found.from,found.to,at)});
 }catch(error){
  if(!['film_person_precondition','film_person_revision_conflict','film_person_redirect'].includes(error?.code))throw error;
  return refused('changed');
 }
 console.log(JSON.stringify({event:'film_tmdb_replace',filmId,from:found.from,to:found.to}));
 return {result:'replaced',from:found.from,to:found.to};
}
