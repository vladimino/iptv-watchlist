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
// Provider-safe read and proof sizes of the UNBOUNDED evidence (general Film writers, AIR-808 S3.2b review): they bound ONE statement (100 bound parameters, a page of rows), never the evidence.
// READ_IDS ids per statement; READ_PAGE rows per page (keyset on the primary key); PROOF_LINKS links per combined proof statement (3 x 30 + 3 = 93 parameters); PROOF_EDGES redirect edges per proof statement (2 x 40 = 80).
export const EVIDENCE_READ_IDS=50;
export const EVIDENCE_READ_PAGE=500;
export const EVIDENCE_PROOF_LINKS=30;
export const EVIDENCE_PROOF_EDGES=40;
const FILM_ID=/^film:.+/;
const chunksOf=(list,size)=>{const out=[];for(let at=0;at<list.length;at+=size)out.push(list.slice(at,at+size));return out;};
// Keyset pages of one chunk: `sql` ends in `AND <key>>? ORDER BY <key> LIMIT PAGE`; the part's ids bind first, the last key read last. A short page ends the chunk.
async function pagedBy(db,sql,part,key){
 const out=[];
 let after='';
 for(;;){
  const rows=await many(db,sql,[...part,after]);
  out.push(...rows);
  if(rows.length<EVIDENCE_READ_PAGE)return out;
  after=rows[rows.length-1][key];
 }
}
const filmIdOf=value=>{if(typeof value!=='string'||!FILM_ID.test(value))throw failed('film_person_invalid');return value;};
const OWNER_ENTRY_SQL="SELECT source_key,identity_link,identity_state,payload_json,generation FROM owner_review_entry WHERE kind='film' AND identity_state='verified' AND identity_link IN ";

// Read only. The owner-review token of ONE Film: the marker generation and the verified owner rows of the Film and every id redirected to it. Fails closed with
// `localization_owner_unavailable` when the owner domain is not D1-authoritative (absent tables, mode r2, a writes value other than open/held, a read error): without it
// the precedence cannot be proven. A redirect chain deeper or wider than its bound fails with `film_person_bounded`.
// `bounded:false` (the general Film writers, AIR-808 S3.2b review): the SAME evidence WITHOUT the projection-only bounds above. The redirect closure and the owner rows are read completely, in
// provider-safe chunks and keyset pages, so a survivor with any number of retired ids or owner rows is served; only a redirect cycle (a retired id met twice) is refused. The token then also
// carries the closure's redirect `edges` ([from_id, to_film_id]) that `ownerEvidenceStatements` proves in the batch. The digest identity is unchanged. The projection keeps its bounds.
export async function readOwnerReviewToken(env,id,{bounded=true}={}){
 const db=database(env);
 if(!db)throw failed('film_person_unavailable');
 const filmId=filmIdOf(id);
 let marker;
 try{marker=await one(db,'SELECT mode,generation,writes FROM owner_review_authority WHERE id=1');}
 catch(error){throw failed('localization_owner_unavailable',error);}
 if(!marker||marker.mode!=='d1'||(marker.writes!=='open'&&marker.writes!=='held'))throw failed('localization_owner_unavailable');
 const unbounded=bounded===false;
 const links=[filmId],edges=[];
 try{
  if(unbounded){
   const seen=new Set(links);
   let frontier=[filmId];
   while(frontier.length){
    // independent chunks of one level are read concurrently (one round trip of latency per level, not per chunk)
    const levels=await Promise.all(chunksOf(frontier,EVIDENCE_READ_IDS).map(part=>pagedBy(db,`SELECT from_id,to_film_id FROM film_redirect WHERE to_film_id IN (${part.map(()=>'?').join(',')}) AND from_id>? ORDER BY from_id LIMIT ${EVIDENCE_READ_PAGE}`,part,'from_id')));
    const next=[];
    for(const row of levels.flat()){if(seen.has(row.from_id))throw failed('film_person_bounded');seen.add(row.from_id);links.push(row.from_id);next.push(row.from_id);edges.push([row.from_id,row.to_film_id]);}
    frontier=next;
   }
  }else{
  let frontier=[filmId];
  for(let round=0;frontier.length;round++){
   if(round>=PROJECTION_REDIRECT_DEPTH)throw failed('film_person_bounded');
   const rows=await many(db,`SELECT from_id FROM film_redirect WHERE to_film_id IN (${frontier.map(()=>'?').join(',')}) ORDER BY from_id`,frontier);
   frontier=[];
   for(const row of rows){if(links.includes(row.from_id))throw failed('film_person_bounded');links.push(row.from_id);frontier.push(row.from_id);}
   if(links.length>PROJECTION_ANCESTOR_CAP)throw failed('film_person_bounded');
  }
  }
 }catch(error){if(error?.code)throw error;throw failed('film_person_unavailable',error);}
 let entries;
 try{
  if(unbounded){
   entries=(await Promise.all(chunksOf(links,EVIDENCE_READ_IDS).map(part=>pagedBy(db,`${OWNER_ENTRY_SQL}(${part.map(()=>'?').join(',')}) AND source_key>? ORDER BY source_key LIMIT ${EVIDENCE_READ_PAGE}`,part,'source_key')))).flat();
   entries.sort((a,b)=>a.source_key<b.source_key?-1:a.source_key>b.source_key?1:0);
  }else entries=await many(db,`${OWNER_ENTRY_SQL}(${links.map(()=>'?').join(',')}) ORDER BY source_key`,links);
 }catch(error){throw failed('localization_owner_unavailable',error);}
 if(!unbounded&&entries.length>PROJECTION_OWNER_ENTRY_CAP)throw failed('film_person_bounded');
 const generation=Number(marker.generation);
 if(entries.some(row=>Number(row.generation)!==generation))throw failed('localization_owner_unavailable');
 const rows=entries.map(row=>({sourceKey:row.source_key,link:row.identity_link,payload:row.payload_json}));
 const byLink=ownerCandidatesFromEntries(entries);
 const values=links.flatMap(link=>byLink.get(link)||[]);
 return {generation,links,rows,values,...(unbounded?{edges}:{}),digest:await digestOf({operation:'owner_review_token',generation,links,rows})};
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


// The batch proof of an UNBOUNDED token (general Film writers), the same three facts as `ownerTokenStatements` proved set-wise in provider-safe chunks, with no cap on links, edges or owner rows:
//  (1) the marker is still d1 at the generation read. Owner rows are written ONLY by the whole-document replace of src/owner-review-d1.js (DELETE all, INSERT all at the new generation, the marker
//      moving in the same commit), so an unchanged marker generation proves that no owner row was added, changed or removed since the read;
//  (2) per chunk of links: every verified Film owner row of the chunk carries the generation read, and the chunk holds exactly the consumed number of them (a re-link moves the count);
//  (3) per chunk of links, exactly the consumed number of redirect rows point INTO it, and per chunk of consumed edges every edge still exists as read: together no redirect into the closure was
//      added, removed or re-pointed (a merge into the Film or into an ancestor moves the closure; a merge into the Film itself also moves the Film revision CAS of the same batch).
// The statement count is 1 + ceil(links/30) + ceil(edges/40); a Film without retired ids and owner rows adds two statements over the marker.
export function ownerEvidenceStatements(token,assertSql){
 if(!Array.isArray(token.edges))throw new TypeError('film_owner_evidence_unbounded_token_required');
 const marks=list=>list.map(()=>'?').join(',');
 const out=[[assertSql("EXISTS (SELECT 1 FROM owner_review_authority WHERE id=1 AND mode='d1' AND generation=?)"),[token.generation]]];
 const ownersOf=new Map();
 for(const row of token.rows)ownersOf.set(row.link,(ownersOf.get(row.link)||0)+1);
 const edgesInto=new Map();
 for(const [,to] of token.edges)edgesInto.set(to,(edgesInto.get(to)||0)+1);
 for(const part of chunksOf(token.links,EVIDENCE_PROOF_LINKS)){
  const owners=part.reduce((sum,link)=>sum+(ownersOf.get(link)||0),0),into=part.reduce((sum,link)=>sum+(edgesInto.get(link)||0),0);
  out.push([assertSql(`NOT EXISTS (SELECT 1 FROM owner_review_entry WHERE kind='film' AND identity_state='verified' AND identity_link IN (${marks(part)}) AND generation<>?) `
   +`AND (SELECT COUNT(*) FROM owner_review_entry WHERE kind='film' AND identity_state='verified' AND identity_link IN (${marks(part)}))=? `
   +`AND (SELECT COUNT(*) FROM film_redirect WHERE to_film_id IN (${marks(part)}))=?`),[...part,token.generation,...part,owners,...part,into]]);
 }
 for(const part of chunksOf(token.edges,EVIDENCE_PROOF_EDGES))
  out.push([assertSql(`(SELECT COUNT(*) FROM film_redirect WHERE (from_id,to_film_id) IN (VALUES ${part.map(()=>'(?,?)').join(',')}))=?`),[...part.flat(),part.length]]);
 return out;
}
