// AIR-1287 (ADR 0323): which stored TMDB credits of a Film a fresh, complete TMDB list no longer names. Read only; the producer removes them through the fenced Film writer.
import {database,many} from './film-person-authority.js';

// The holder of a credit's Person id: its record's current Person, else the Person it was redirected to, else itself.
const holder=id=>`COALESCE((SELECT m.person_id FROM person_record m WHERE m.record_id=${id}),(SELECT d.to_person_id FROM person_redirect d WHERE d.from_id=${id}),${id})`;
const STORED=`SELECT c.person_id AS personId,c.role AS role FROM film_person_credit c WHERE c.film_id=? AND (c.person_id GLOB 'person:tmdb_actor/*' OR c.person_id GLOB 'person:tmdb_director/*')
 AND c.role IN (SELECT DISTINCT json_extract(value,'$[1]') FROM json_each(?))
 AND NOT EXISTS (SELECT 1 FROM json_each(?) e WHERE json_extract(e.value,'$[0]')=c.person_id AND json_extract(e.value,'$[1]')=c.role)`;
// A Person the list still names, under whatever record id the stored row carries: the holder of a listed record, or the holder that claims a listed TMDB key.
// CROSS JOIN keeps the list as the outer loop, so each claim is one primary-key seek; without it SQLite reads every `tmdb_person` claim. MATERIALIZED builds the set once, not once per stored credit.
const KEPT=`WITH e(p,r) AS (SELECT json_extract(value,'$[0]'),json_extract(value,'$[1]') FROM json_each(?)),
 kept(p,r) AS MATERIALIZED (SELECT ${holder('e.p')},e.r FROM e UNION SELECT k.person_id,e.r FROM e CROSS JOIN person_key_claim k ON k.scheme='tmdb_person' AND k.value=substr(e.p,instr(e.p,'/')+1))`;

// expected: the items of the WHOLE expected set (every chunk). persons: whether the canonical Person tables exist. A role the list names nobody of is not compared: its stored credits stay. -> [{personId,role}]
export async function staleTmdbCredits(env,{filmId,expected,persons}){
 if(!expected.length)return [];
 const pairs=JSON.stringify(expected.map(item=>[item.personId,item.role]));
 const db=database(env);
 if(!persons)return many(db,STORED,[filmId,pairs,pairs]);
 return many(db,`${KEPT} ${STORED} AND NOT EXISTS (SELECT 1 FROM kept WHERE kept.p=${holder('c.person_id')} AND kept.r=c.role)`,[pairs,filmId,pairs,pairs]);
}
