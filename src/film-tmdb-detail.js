// ADR 0244 amendment (27 Dec 2026): the production countries of a Film and the characters its actors played or voiced, as TMDB states them. One row per value (migration 0116).
// Two writers of the same batch: the Catalog Enrichment step, from the detail answer it already has, and the background fill of the queue `film_tmdb_detail` (observed_at NULL).
// Before the schema exists every entry point here does nothing.
import {database,many,one} from './film-person-authority.js';
import {holderSql} from './canonical-person-key.js';

const NO_SCHEMA=/no such table: (main\.)?film_(tmdb_detail|production_country|character)\b/;
export const missingSchema=error=>NO_SCHEMA.test(String(error?.message)+' '+String(error?.cause?.message));
const ANNOTATION=/\s*\((voice|uncredited)\)/gi;

// TMDB writes several characters of one actor as one string ("A / B (voice)") and, rarely, as several cast entries. A closing "(voice)" speaks for every character before it.
export function parseCharacters(text){
 const parts=String(text??'').split(/\s+\/\s+/).map(part=>part.trim()).filter(Boolean);
 const allVoiced=/\(voice\)/i.test(parts.at(-1)||'');
 return parts.map(part=>({name:part.replace(ANNOTATION,'').trim().slice(0,500)||null,voice:allVoiced||/\(voice\)/i.test(part)})).filter(item=>item.name||item.voice);
}
// The two facts of one TMDB movie detail answer. null: a section cannot be read, which is never the same as "none".
export function tmdbDetailOf(json){
 const countries=json?.production_countries,cast=json?.credits?.cast;
 if(!Array.isArray(countries)||!Array.isArray(cast))return null;
 const codes=[...new Set(countries.map(item=>item?.iso_3166_1).filter(code=>typeof code==='string'&&/^[A-Z]{2}$/.test(code)))];
 const byActor=new Map();
 for(const entry of [...cast].sort((a,b)=>(a?.order??1e9)-(b?.order??1e9))){
  const id=String(entry?.id??'');
  if(!/^[1-9]\d{0,11}$/.test(id))return null;
  const known=byActor.get(id)||new Map();
  for(const item of parseCharacters(entry.character))known.set((item.name??'').toLowerCase(),{name:item.name,voice:item.voice||!!known.get((item.name??'').toLowerCase())?.voice});
  byActor.set(id,known);
 }
 const characters=[...byActor].flatMap(([id,known])=>[...known.values()].map((item,position)=>['person:tmdb_actor/'+id,position,item.name,item.voice?1:0]));
 return {countries:codes,characters};
}

// One guarded batch: every statement holds only while the queue row still names the TMDB id the answer came from. An unchanged observation writes nothing.
export async function writeFilmTmdbDetail(env,{filmId,tmdbId,detail,now}){
 const db=database(env),id=String(tmdbId);
 const row=await one(db,'SELECT tmdb_id,observed_at FROM film_tmdb_detail WHERE film_id=?',[filmId]);
 if(!row||row.tmdb_id!==id)return 'not_queued';
 if(row.observed_at){
  const countries=(await many(db,'SELECT country_code FROM film_production_country WHERE film_id=? ORDER BY position',[filmId])).map(item=>item.country_code);
  const characters=(await many(db,'SELECT record_id,position,character_name,voice FROM film_character WHERE film_id=? ORDER BY record_id,position',[filmId])).map(item=>[item.record_id,Number(item.position),item.character_name,Number(item.voice)]);
  const sorted=list=>JSON.stringify([...list].sort((a,b)=>a[0]<b[0]?-1:a[0]>b[0]?1:a[1]-b[1]));
  if(JSON.stringify(countries)===JSON.stringify(detail.countries)&&sorted(characters)===sorted(detail.characters))return 'unchanged';
 }
 const held='EXISTS (SELECT 1 FROM film_tmdb_detail WHERE film_id=? AND tmdb_id=?)';
 await db.batch([
  db.prepare('DELETE FROM film_production_country WHERE film_id=? AND '+held).bind(filmId,filmId,id),
  db.prepare('INSERT INTO film_production_country (film_id,country_code,position) SELECT ?,value,key FROM json_each(?) WHERE '+held).bind(filmId,JSON.stringify(detail.countries),filmId,id),
  db.prepare('DELETE FROM film_character WHERE film_id=? AND '+held).bind(filmId,filmId,id),
  db.prepare("INSERT INTO film_character (film_id,record_id,position,character_name,voice) SELECT ?,json_extract(value,'$[0]'),json_extract(value,'$[1]'),json_extract(value,'$[2]'),json_extract(value,'$[3]') FROM json_each(?) WHERE "+held).bind(filmId,JSON.stringify(detail.characters),filmId,id),
  db.prepare("UPDATE film_tmdb_detail SET observed_at=?,failures=0,retry_at='' WHERE film_id=? AND tmdb_id=?").bind(now,filmId,id),
 ]);
 return 'written';
}

// ADR 0328: the countries of a series. Its queue row is written as already observed under the token `tv:<id>`, so the movie background fill never asks it and a later movie claim replaces it (the anchor triggers). No characters.
export async function writeFilmTvCountries(env,{filmId,tvToken,countries,now}){
 const db=database(env),id=String(tvToken);
 const stored=(await many(db,'SELECT country_code FROM film_production_country WHERE film_id=? ORDER BY position',[filmId])).map(item=>item.country_code);
 const row=await one(db,'SELECT tmdb_id,observed_at FROM film_tmdb_detail WHERE film_id=?',[filmId]);
 if(row?.tmdb_id===id&&row.observed_at&&JSON.stringify(stored)===JSON.stringify(countries))return 'unchanged';
 const still="EXISTS (SELECT 1 FROM film_external_id WHERE film_id=? AND scheme='tmdb_tv' AND value=? AND trusted=1 AND conflicting=0)",params=[filmId,id.slice(3)];
 await db.batch([
  db.prepare('DELETE FROM film_production_country WHERE film_id=? AND '+still).bind(filmId,...params),
  db.prepare('INSERT INTO film_production_country (film_id,country_code,position) SELECT ?,value,key FROM json_each(?) WHERE '+still).bind(filmId,JSON.stringify(countries),...params),
  db.prepare('DELETE FROM film_character WHERE film_id=? AND '+still).bind(filmId,...params),
  db.prepare("INSERT INTO film_tmdb_detail (film_id,tmdb_id,observed_at) SELECT ?,?,? WHERE "+still+" ON CONFLICT(film_id) DO UPDATE SET tmdb_id=excluded.tmdb_id,observed_at=excluded.observed_at,failures=0,retry_at=''").bind(filmId,id,now,...params),
 ]);
 return 'written';
}

// The Film page reads (ADR 0244 amendment). A character row is keyed by the TMDB actor record; its canonical Person is the holder of that record's `tmdb_person` key, the same rule that
// claims a key (ADR 0242): the Person holding the native actor or director record, else the one Person with trusted evidence of it. It follows merge and split, and no name is compared.
export const FILM_PAGE_CHARACTER_LIMIT=2000;
const COUNTRIES_SQL='SELECT country_code FROM film_production_country WHERE film_id=? ORDER BY position LIMIT 100';
const CHARACTERS_SQL='SELECT '+holderSql('k')+" AS person_id,k.character_name,k.voice FROM (SELECT 'tmdb_person' AS scheme,substr(record_id,19) AS value,record_id,position,character_name,voice FROM film_character WHERE film_id=? ORDER BY record_id,position LIMIT "+FILM_PAGE_CHARACTER_LIMIT+') k ORDER BY k.record_id,k.position';
// Statements for the caller's one batch. Characters are read only under the canonical Person authority: no other answer has a Person to attach them to.
export const filmPageDetailSpecs=(filmId,{characters})=>[[COUNTRIES_SQL,[filmId],'many'],...(characters?[[CHARACTERS_SQL,[filmId],'many']]:[])];
// One entry per character name of one actor in one Film; a voiced row marks it voiced.
function addCharacter(list,row){
 const name=row.character_name??null,same=list.find(item=>(item.name??'').toLowerCase()===(name??'').toLowerCase());
 if(same)same.voice=same.voice||Number(row.voice)===1;else list.push({name,voice:Number(row.voice)===1});
}

// The characters one Person played in many Films, for the filmography rows, in ONE statement: filmId -> list; a Film without any is absent.
// The candidate records are the Person's native records and TMDB keys; the holder rule then decides, the same as on the Film page. Decorative: a failed read (or no table yet) leaves the rows without them.
const PERSON_CHARACTERS_SQL="SELECT k.film_id,k.character_name,k.voice FROM (SELECT film_id,'tmdb_person' AS scheme,substr(record_id,19) AS value,record_id,position,character_name,voice FROM film_character"
 +" WHERE film_id IN (SELECT value FROM json_each(?)) AND record_id IN (SELECT record_id FROM person_record WHERE person_id=? UNION SELECT 'person:tmdb_actor/'||e.value FROM person_record r JOIN person_record_external_id e ON e.record_id=r.record_id WHERE r.person_id=? AND e.scheme='tmdb_person')) k"
 +' WHERE '+holderSql('k')+'=? ORDER BY k.film_id,k.record_id,k.position';
export async function readPersonCharacters(env,personId,filmIds){
 const found=new Map();
 if(!filmIds.length||!database(env))return found;
 let rows;
 try{rows=await many(database(env),PERSON_CHARACTERS_SQL,[JSON.stringify(filmIds),personId,personId,personId]);}
 catch(error){if(!missingSchema(error))console.warn(JSON.stringify({event:'person_characters_read_failed',reason:String(error?.code||'unknown').slice(0,80)}));return found;}
 for(const row of rows)addCharacter(found.get(row.film_id)??found.set(row.film_id,[]).get(row.film_id),row);
 return found;
}

// The answers of those statements laid over the typed sections: `metadata.countries` (stored order) and `characters` of an actor credit. Nothing stored: nothing added.
export function withFilmPageDetail(sections,[countries=[],characters=[]]){
 const out={...sections};
 if(countries.length&&sections.metadata?.reason!=='survivor_moved')out.metadata={...sections.metadata,countries:countries.map(row=>row.country_code)};
 const byPerson=new Map();
 for(const row of characters){
  if(!row.person_id)continue;
  addCharacter(byPerson.get(row.person_id)||byPerson.set(row.person_id,[]).get(row.person_id),row);
 }
 if(byPerson.size&&sections.credits?.authority==='canonical')
  out.credits={...sections.credits,people:sections.credits.people.map(person=>person.role==='actor'&&byPerson.has(person.personId)?{...person,characters:byPerson.get(person.personId)}:person)};
 return out;
}

export async function readProductionCountries(env,filmId){
 try{return (await many(database(env),'SELECT country_code FROM film_production_country WHERE film_id=? ORDER BY position',[filmId])).map(item=>item.country_code);}
 catch(error){if(missingSchema(error))return [];throw error;}
}

// The countries of many Films in ONE statement with one bind, for the card lists. filmId -> codes in the stored order; a Film without any is absent. The line is decorative: a failed read (or no table yet) is logged and leaves it out, never failing the list.
export async function readCountriesByFilm(env,filmIds){
 const ids=[...new Set((filmIds||[]).filter(Boolean))],found=new Map();
 if(!ids.length||!database(env))return found;
 let rows;
 try{rows=await many(database(env),'SELECT film_id,country_code FROM film_production_country WHERE film_id IN (SELECT value FROM json_each(?)) ORDER BY film_id,position',[JSON.stringify(ids)]);}
 catch(error){if(!missingSchema(error))console.warn(JSON.stringify({event:'film_countries_read_failed',reason:String(error?.code||'unknown').slice(0,80)}));return found;}
 for(const row of rows)(found.get(row.film_id)??found.set(row.film_id,[]).get(row.film_id)).push(row.country_code);
 return found;
}

// The background fill: a few queued Films per firing, only while no Film or Person enrichment run holds its lease, so it never competes with them.
export const BACKFILL_PER_FIRING=10;
const HOUR=3600000;
const retryAfter=(now,failures)=>new Date(Date.parse(now)+Math.min(24*HOUR*2**Math.min(failures-1,5),30*24*HOUR)).toISOString();
export async function backfillTmdbDetail(env,{fetchDetail,clock=()=>new Date().toISOString(),hold=null,limit=BACKFILL_PER_FIRING}){
 const db=database(env);
 if(!db)return {state:'inert'};
 const now=clock();
 let rows;
 try{rows=await many(db,'SELECT film_id,tmdb_id,failures FROM film_tmdb_detail WHERE observed_at IS NULL AND retry_at<=? ORDER BY retry_at,film_id LIMIT ?',[now,limit]);}
 catch(error){if(missingSchema(error))return {state:'inert'};throw error;}
 if(!rows.length)return {state:'idle'};
 const control=await one(db,'SELECT state FROM catalog_enrichment_control WHERE id=1');
 if(control?.state!=='active')return {state:'not_active'};
 const busy=await one(db,"SELECT 1 AS x FROM projection_run WHERE projection IN ('catalog_enrichment','person_enrichment') AND lease_id IS NOT NULL AND lease_until>? LIMIT 1",[now]);
 if(busy||(hold&&await hold()))return {state:'yielded'};
 const out={state:'ran',written:0,failed:0};
 const later=(row,failures,retryAt)=>db.prepare('UPDATE film_tmdb_detail SET failures=?,retry_at=? WHERE film_id=? AND tmdb_id=?').bind(failures,retryAt,row.film_id,row.tmdb_id).run();
 for(const row of rows){
  const failures=Number(row.failures)+1;
  try{
   const answer=await fetchDetail(env,{id:row.tmdb_id});
   // An outage, a limit or a cooldown is not counted against the Film and ends the firing. The row steps aside for an hour, so one record that never answers cannot hold the head of the queue.
   if(answer.status==='transport'){await later(row,Number(row.failures),new Date(Date.parse(now)+HOUR).toISOString());break;}
   if(answer.status==='ok'&&answer.detail){await writeFilmTmdbDetail(env,{filmId:row.film_id,tmdbId:row.tmdb_id,detail:answer.detail,now:clock()});out.written++;continue;}
  }catch(error){console.log(JSON.stringify({event:'film_tmdb_detail_failed',filmId:row.film_id,error:String(error?.message).slice(0,200)}));}
  await later(row,failures,retryAfter(now,failures));
  out.failed++;
 }
 return out;
}
