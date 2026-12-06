// AIR-808 S3.2b: the owner-review evidence of ONE Film (token read and the batch predicates that fence it), moved out of src/film-localization-projection.js so the canonical Film writers and
// the projection share ONE implementation without importing each other. WRITER-FREE: it imports only the authority reader, the pure resolution and the pure digest. `ownerTokenStatements`
// takes the fence builder (`fenced.assertSql` of canonical-mutations) as an argument, so this module needs no writer. The behaviour, the digest identity (`owner_review_token`) and every
// refusal code are unchanged; the projection re-exports the same functions.
import {database,failed,many,one} from './film-person-authority.js';
import {ownerCandidatesFromEntries} from './localization-resolution.js';
import {digestOf} from './canonical-digest.js';

export const PROJECTION_OWNER_ENTRY_CAP=16;
export const PROJECTION_REDIRECT_DEPTH=8;
export const PROJECTION_ANCESTOR_CAP=32;
const FILM_ID=/^film:.+/;
const filmIdOf=value=>{if(typeof value!=='string'||!FILM_ID.test(value))throw failed('film_person_invalid');return value;};
const OWNER_ENTRY_SQL="SELECT source_key,identity_link,identity_state,payload_json,generation FROM owner_review_entry WHERE kind='film' AND identity_state='verified' AND identity_link IN ";

// Read only. The owner-review token of ONE Film: the marker generation and the verified owner rows of the Film and every id redirected to it. Fails closed with
// `localization_owner_unavailable` when the owner domain is not D1-authoritative (absent tables, mode r2, a writes value other than open/held, a read error): without it
// the precedence cannot be proven. A redirect chain deeper or wider than its bound fails with `film_person_bounded`.
export async function readOwnerReviewToken(env,id){
 const db=database(env);
 if(!db)throw failed('film_person_unavailable');
 const filmId=filmIdOf(id);
 let marker;
 try{marker=await one(db,'SELECT mode,generation,writes FROM owner_review_authority WHERE id=1');}
 catch(error){throw failed('localization_owner_unavailable',error);}
 if(!marker||marker.mode!=='d1'||(marker.writes!=='open'&&marker.writes!=='held'))throw failed('localization_owner_unavailable');
 const links=[filmId];
 try{
  let frontier=[filmId];
  for(let round=0;frontier.length;round++){
   if(round>=PROJECTION_REDIRECT_DEPTH)throw failed('film_person_bounded');
   const rows=await many(db,`SELECT from_id FROM film_redirect WHERE to_film_id IN (${frontier.map(()=>'?').join(',')}) ORDER BY from_id`,frontier);
   frontier=[];
   for(const row of rows){if(links.includes(row.from_id))throw failed('film_person_bounded');links.push(row.from_id);frontier.push(row.from_id);}
   if(links.length>PROJECTION_ANCESTOR_CAP)throw failed('film_person_bounded');
  }
 }catch(error){if(error?.code)throw error;throw failed('film_person_unavailable',error);}
 let entries;
 try{entries=await many(db,`${OWNER_ENTRY_SQL}(${links.map(()=>'?').join(',')}) ORDER BY source_key`,links);}
 catch(error){throw failed('localization_owner_unavailable',error);}
 if(entries.length>PROJECTION_OWNER_ENTRY_CAP)throw failed('film_person_bounded');
 const generation=Number(marker.generation);
 if(entries.some(row=>Number(row.generation)!==generation))throw failed('localization_owner_unavailable');
 const rows=entries.map(row=>({sourceKey:row.source_key,link:row.identity_link,payload:row.payload_json}));
 const byLink=ownerCandidatesFromEntries(entries);
 const values=links.flatMap(link=>byLink.get(link)||[]);
 return {generation,links,rows,values,digest:await digestOf({operation:'owner_review_token',generation,links,rows})};
}

// The owner-review predicates of the batch (ADR 0218 decision 3): (1) the marker is still d1 at the generation read; (2) every verified Film owner row of the closure carries
// that generation, and exactly the consumed rows (same key, link and payload) are the verified owner rows of the links; (3) the redirect closure is the one read: every
// redirect INTO a link starts from a link, and every ancestor still redirects into the closure. An owner commit between plan and commit moves the generation; a re-link moves
// the count or a row; a merge into the Film or into one of its ancestors moves the closure (the Film revision CAS covers a merge into the Film itself).
export function ownerTokenStatements(token,assertSql){
 const marks=list=>list.map(()=>'?').join(',');
 const ancestors=token.links.slice(1);
 const out=[[assertSql("EXISTS (SELECT 1 FROM owner_review_authority WHERE id=1 AND mode='d1' AND generation=?)"),[token.generation]]];
 out.push([assertSql(`NOT EXISTS (SELECT 1 FROM owner_review_entry WHERE kind='film' AND identity_state='verified' AND identity_link IN (${marks(token.links)}) AND generation<>?)`),[...token.links,token.generation]]);
 out.push([assertSql(`(SELECT COUNT(*) FROM owner_review_entry WHERE kind='film' AND identity_state='verified' AND identity_link IN (${marks(token.links)}))=?`),[...token.links,token.rows.length]]);
 out.push([assertSql(`NOT EXISTS (SELECT 1 FROM film_redirect WHERE to_film_id IN (${marks(token.links)}) AND from_id NOT IN (${marks(token.links)}))`),[...token.links,...token.links]]);
 if(ancestors.length)out.push([assertSql(`(SELECT COUNT(*) FROM film_redirect WHERE from_id IN (${marks(ancestors)}) AND to_film_id IN (${marks(token.links)}))=?`),[...ancestors,...token.links,ancestors.length]]);
 for(const row of token.rows)out.push([assertSql("EXISTS (SELECT 1 FROM owner_review_entry WHERE kind='film' AND source_key=? AND identity_state='verified' AND identity_link=? AND payload_json=?)"),[row.sourceKey,row.link,row.payload]]);
 return out;
}

