// AIR-1151: the statements of the «Без русского имени» list (ADR 0273 amendment 9). The list is the People for whom automatic name enrichment can do nothing more, so only the owner can; the rule is read off
// src/person-enrichment-{producer,lane,plan}.js. Scope: the directors and the first TOP_BILLED billed actors of the Films the owner watched, rated or has in the Watchlist. SELECTs only, no programme document.
// A request reads one keyset batch of scope Films, so its cost does not grow with the catalogue. The answer is candidates: the caller judges each by the `localization-missing` rule.
import {database,many} from './film-person-authority.js';
import {readFactAuthorities,sameFactAuthorities,watchedFilmSql,watchlistFilmSql,WATCHED_FILM_IDS_SQL} from './person-film-facts.js';
import {TOP_BILLED} from './person-enrichment-priority.js';
import {notRemoved,removalAware} from './film-removal-sql.js';

// One keyset batch of the scope Films, from the given id (included). Binds: from, from, limit.
export const SCOPE_FILMS_SQL='SELECT film_id FROM (SELECT w.film_id AS film_id FROM watchlist_film w WHERE w.film_id>=? AND '+notRemoved('w.film_id')+' UNION '+WATCHED_FILM_IDS_SQL+' AND x.film_id>=? AND '+notRemoved('x.film_id')+') ORDER BY film_id LIMIT ?';
const CREDIT='SELECT c.film_id AS film_id,c.person_id AS person_id FROM json_each(?) j CROSS JOIN film_person_credit_record c INDEXED BY film_person_credit_record_by_film ON c.film_id=j.value AND ';
export const SCOPE_CREDITS_SQL=CREDIT+"c.role='director' UNION ALL "+CREDIT+"c.role='actor' AND c.source_ordinal<"+TOP_BILLED;

const NAME_ROW="SELECT 1 FROM person_enrichment_state s WHERE s.person_id=j.value AND s.part='name' AND ";
const HAS_NAME="EXISTS (SELECT 1 FROM person_record r CROSS JOIN person_record_alias a ON a.record_id=r.record_id WHERE r.person_id=j.value AND a.kind='name')";
const HAS_TMDB_KEY="EXISTS (SELECT 1 FROM person_record r WHERE r.person_id=j.value AND (r.record_id GLOB 'person:tmdb_*' OR EXISTS (SELECT 1 FROM person_record_external_id e WHERE e.record_id=r.record_id AND e.scheme='tmdb_person')))";
const HAS_WIKIDATA_KEY="EXISTS (SELECT 1 FROM person_record r CROSS JOIN person_record_external_id e ON e.record_id=r.record_id WHERE r.person_id=j.value AND e.scheme='wikidata')";
// Only the history cohort is translated by AI (aiEligible), so every other cohort ends at the external lookups.
const NEVER_AI="EXISTS (SELECT 1 FROM person_enrichment_state s WHERE s.person_id=j.value AND s.part='person' AND s.source='*' AND s.cohort<>'history')";
// Binds: the JSON array of Person ids. Pending work (a signal not yet admitted, a due lookup or AI row, or a `deferred_repair` one, which is retried without end) is never a dead end.
export const DEAD_END_SQL="SELECT j.value AS person_id FROM json_each(?) j WHERE NOT EXISTS (SELECT 1 FROM enrichment_signal g INDEXED BY sqlite_autoindex_enrichment_signal_1 WHERE g.kind IN ('person_admitted','person_changed') AND g.subject=j.value AND g.state='pending' AND g.acked_version<g.version)"
 // a pending row of a source with no key to ask will close as not_applicable without a question, so it is not waited for
 +' AND NOT EXISTS ('+NAME_ROW+"s.status IN ('due','deferred_repair') AND CASE s.source WHEN 'tmdb' THEN "+HAS_TMDB_KEY+" WHEN 'wikidata' THEN "+HAS_WIKIDATA_KEY+' ELSE 1 END)'
 +' AND (EXISTS ('+NAME_ROW+"s.status='needs_attention')"
 // the translation step is over, whatever it ended with: a Person it did name is dropped by the caller's rule
 +' OR EXISTS ('+NAME_ROW+"s.source='ai' AND s.status IN ('complete','complete_with_gaps','not_applicable'))"
 // a key is asserted but not held (conflicting, untrusted or ambiguous): the lookup closes without asking and the model waits for the inventory forever
 +' OR EXISTS ('+NAME_ROW+"s.status='not_applicable' AND s.reason='no_proven_key' AND CASE s.source WHEN 'tmdb' THEN "+HAS_TMDB_KEY+" WHEN 'wikidata' THEN "+HAS_WIKIDATA_KEY+' ELSE 0 END)'
 // TMDB answered without a Russian name and no AI step will follow
 +' OR CASE WHEN EXISTS ('+NAME_ROW+"s.source='tmdb' AND s.status IN ('complete','complete_with_gaps')) THEN EXISTS ("+NAME_ROW+"s.source='tmdb' AND COALESCE(s.reason,'') NOT IN ('written','display_kept')) AND ("+NEVER_AI+' OR NOT '+HAS_NAME+')'
 // no TMDB key to ask: nothing to translate, or a cohort the model never sees
 +' ELSE NOT '+HAS_TMDB_KEY+' AND (NOT '+HAS_NAME+' OR '+NEVER_AI+') END)';
// Of [personId, firstFilmOfTheBatch] pairs, the People already listed under an earlier scope Film. Binds: the JSON array of pairs.
export const EARLIER_SQL="SELECT json_extract(j.value,'$[0]') AS person_id FROM json_each(?) j WHERE EXISTS (SELECT 1 FROM film_person_credit_record c INDEXED BY film_person_credit_record_by_person WHERE c.person_id=json_extract(j.value,'$[0]') AND c.role IN ('director','actor') AND c.film_id<json_extract(j.value,'$[1]') AND "+notRemoved('c.film_id')+" AND (c.role='director' OR c.source_ordinal<"+TOP_BILLED+') AND ('+watchlistFilmSql('c.film_id')+' OR '+watchedFilmSql('c.film_id')+'))';

export const DEAD_END_FILMS=30;
const byText=(a,b)=>(a<b?-1:a>b?1:0);
// `after` is null or the previous `next`: [first Film id of the batch, last Person id served from it]. -> {ids, next, examined}, or {unavailable} while watched or Watchlist cannot be read (a narrower scope is never served as the whole one)
export async function readNameDeadEnd(env,{after=null,limit}){
 const authorities=await readFactAuthorities(env);
 const refusal=authorities.personal.ok?authorities.watchlist.reason:authorities.personal.reason;
 if(refusal)return {unavailable:refusal};
 const page=await readBatch(env,{after,limit});
 return sameFactAuthorities(authorities,await readFactAuthorities(env))?page:{unavailable:'facts_moved'};
}
async function readBatch(env,{after,limit}){
 const db=database(env),[from,served]=after===null?['','']:after;
 const rows=(await removalAware(sql=>many(db,sql(SCOPE_FILMS_SQL),[from,from,DEAD_END_FILMS+1]))).map(row=>row.film_id),films=rows.slice(0,DEAD_END_FILMS);
 if(!films.length)return {ids:[],next:null,examined:0};
 const credited=await many(db,SCOPE_CREDITS_SQL,[JSON.stringify(films),JSON.stringify(films)]);
 const people=[...new Set(credited.map(row=>row.person_id))];
 let dead=(await many(db,DEAD_END_SQL,[JSON.stringify(people)])).map(row=>row.person_id).filter(id=>byText(id,served)>0).sort(byText);
 // The page is cut BEFORE the earlier-Film check, so that check reads the filmographies of at most `limit` People; a page may therefore be shorter than `limit`.
 const head=dead.slice(0,limit);
 let ids=head;
 if(head.length){
  const earlier=new Set((await removalAware(sql=>many(db,sql(EARLIER_SQL),[JSON.stringify(head.map(id=>[id,films[0]]))]))).map(row=>row.person_id));
  ids=head.filter(id=>!earlier.has(id));
 }
 const next=dead.length>limit?[films[0],head[head.length-1]]:rows.length>films.length?[rows[films.length],'']:null;
 return {ids,next,examined:people.length};
}
