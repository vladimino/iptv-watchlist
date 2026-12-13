// ADR 0255 (Accepted, option A) / AIR-930 review P1.1: the VERIFIED source adapter of the historical rule. DORMANT: nothing in the Worker imports it; it reads only the Ratings-owned D1 documents (the link index and the fact record) through
// the ratings domain's own observation, never upstream, never R2, and writes nothing. A cohort entry supplied by a caller is only a SELECTOR: the entry counts when the CURRENT retained record carries exactly the persisted mark the pinned freeze
// names (the record `identity` mark or an `inferredPairs` entry naming exactly this code and movie id, with the freeze's basis and source digest), the link index ties both aliases to that one record, and no other stored pair or alias competes.
// Alongside the verdict it returns the EXACT SOURCE WITNESS ({key, parts, etag} of the two documents read) that the writer asserts again inside its fenced batch, so a source that moved between the read and the write fails the batch.
import {observeOwned} from './ratings-d1.js';
import {failed} from './film-person-authority.js';

export const COHORT_MARK_BASIS='original_title_exact_year_unique';
export const LINKS_KEY='letterboxd/facts/links.json';
const FACTS_RECORD_PREFIX='letterboxd/facts/films/';
const FACT_KEY=/^[A-Za-z0-9_-]{1,100}$/;
const HEX64=/^[0-9a-f]{64}$/;
const plain=value=>!!value&&typeof value==='object'&&!Array.isArray(value);
const refuse=(verdict,reason)=>({ok:false,verdict,reason});

const markOf=value=>plain(value)&&value.kind==='inferred'&&typeof value.basis==='string'&&typeof value.sourceRef==='string'&&HEX64.test(value.sourceRef)?{basis:value.basis,sourceRef:value.sourceRef}:null;

// -> {ok:true, recordKey, marks:[{via:'identity'|'inferredPairs', basis, sourceRef}], witness:{links:{key,parts,etag}, record:{key,parts,etag}}} | {ok:false, verdict, reason}. Typed infrastructure failures throw.
export async function readRetainedPair(env,{lid,tmdb,sourceRef}){
 let links,doc;
 try{
  links=await observeOwned(env,LINKS_KEY);
  if(!links.owned)return refuse('not_proved','ratings_not_authoritative');
  const index=links.value;
  if(index===null||index===undefined)return refuse('not_proved','ratings_link_absent');
  if(!plain(index))return refuse('not_proved','ratings_links_unreadable');
  const key=index['letterboxd:'+lid];
  if(key===undefined)return refuse('not_proved','ratings_link_absent');
  if(typeof key!=='string'||!FACT_KEY.test(key))return refuse('conflict','ratings_link_malformed');
  const movie=index['tmdb:'+tmdb];
  if(movie===undefined)return refuse('not_proved','ratings_movie_link_absent');
  if(movie!==key)return refuse('conflict','ratings_link_points_elsewhere');
  // Another alias on the same record (another export code of the movie, another movie of the code) is a competing stored link.
  for(const [alias,target] of Object.entries(index))if(target===key&&alias!=='letterboxd:'+lid&&alias!=='tmdb:'+tmdb)return refuse('conflict','ratings_link_ambiguous');
  doc=await observeOwned(env,FACTS_RECORD_PREFIX+key+'.json');
  if(!doc.owned)return refuse('not_proved','ratings_not_authoritative');
  const record=doc.value;
  if(!plain(record))return refuse('not_proved','ratings_record_absent');
  if(record.factKey!==undefined&&record.factKey!==key)return refuse('conflict','ratings_record_disagrees');
  if(!plain(record.links)||record.links.letterboxd!==lid||String(record.links.tmdb)!==tmdb)return refuse('conflict','ratings_record_disagrees');
  if(record.redirectTo||record.migrating)return refuse('conflict','ratings_record_not_settled');
  const marks=[];
  if(record.identity!=null){
   const m=markOf(record.identity);
   if(!m)return refuse('not_proved','mark_unreadable');
   marks.push({via:'identity',...m});
  }
  if(record.inferredPairs!==undefined){
   if(!Array.isArray(record.inferredPairs))return refuse('not_proved','mark_unreadable');
   for(const entry of record.inferredPairs){
    if(!plain(entry)||typeof entry.letterboxd!=='string'||entry.tmdb==null)return refuse('not_proved','mark_unreadable');
    const same=entry.letterboxd===lid,sameMovie=String(entry.tmdb)===tmdb;
    // Another pair on this record that shares the code or the movie is a competing stored pair, whatever its mark says.
    if(same!==sameMovie)return refuse('conflict','competing_pair_on_record');
    if(same&&sameMovie){const m=markOf(entry);if(!m)return refuse('not_proved','mark_unreadable');marks.push({via:'inferredPairs',...m});}
   }
  }
  if(!marks.length)return refuse('not_proved','not_marked_inferred');
  // The persisted mark must be the very one the pinned freeze names: a record re-marked or re-sourced since is not the frozen pair.
  if(marks.some(m=>m.basis!==COHORT_MARK_BASIS||m.sourceRef!==sourceRef))return refuse('conflict','mark_differs_from_freeze');
  return {ok:true,recordKey:key,marks,witness:{links:links.fence,record:doc.fence}};
 }catch(error){
  if(error?.code==='ratings_domain_not_authoritative')return refuse('not_proved','ratings_not_authoritative');
  throw error?.code?error:failed('film_person_unavailable',error);
 }
}
