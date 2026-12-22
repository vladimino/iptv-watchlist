// AIR-997 (ADR 0271 decisions 5 and 7): `sections.credits` of the typed Film detail read while the Person authority is `canonical`.
// It reuses the shared bounded canonical cast selection (at most CAST_CAP holders per role) and its projection, so the Film page and the
// embedded cast cannot disagree about who is named. Portraits are read for the served holders in chunks, never per person. It only reads.
// - Any other Person authority (or a database without the authority table) answers {state:'legacy'}: the caller keeps the credits it reads today.
// - A failed or moved read is `unavailable`, never an empty list. A failed portrait read keeps the names and says `unavailable` for the portraits.
import {CANONICAL_CREDIT_SELECTION_SQL,database,many,one,readBatch} from './film-person-authority.js';
import {projectCastRows} from './canonical-catalog-reader.js';
import {effectivePortrait} from './domain/canonical-person-read-model.js';

export const FILM_CREDITS_ROLE_CAP=200;// the embedded cast's CAST_CAP (tests/film-detail-credits.mjs pins the equality)
export const FILM_CREDITS_PORTRAIT_CHUNK=100;
const MODE_SQL='SELECT mode,generation FROM canonical_person_authority WHERE id=1';
const SELECT_SQL=`SELECT c.*,(SELECT revision FROM canonical_revision WHERE kind='person' AND id=c.person_id) AS holder_revision FROM (${CANONICAL_CREDIT_SELECTION_SQL}) c`;
export const FILM_CREDITS_PORTRAIT_SQL='SELECT r.person_id AS holder,p.record_id,p.source,p.status,p.reference,p.license,p.license_url,p.attribution,p.observed_at FROM person_record r JOIN person_portrait_source p ON p.record_id=r.record_id WHERE r.person_id IN (SELECT value FROM json_each(?)) ORDER BY r.person_id,p.record_id,p.source';
const REVISION_SQL="SELECT id,revision FROM canonical_revision WHERE kind='person' AND id IN (SELECT value FROM json_each(?))";
const absentTable=(error,name)=>new RegExp('no such table:? *(main\\.)?'+name+'\\b','i').test(String(error?.cause?.message||error?.message||error));
const unavailable=reason=>({state:'unavailable',reason});

async function authority(db){
 try{return await one(db,MODE_SQL)||null;}
 catch(error){if(absentTable(error,'canonical_person_authority'))return {mode:'legacy',generation:null};throw error;}
}
const chunks=list=>{const out=[];for(let at=0;at<list.length;at+=FILM_CREDITS_PORTRAIT_CHUNK)out.push(list.slice(at,at+FILM_CREDITS_PORTRAIT_CHUNK));return out;};
// -> Map(holder -> portrait), or null when the portraits cannot be read. A schema without the portrait table is the proven absent portrait.
export async function personPortraits(db,holders){
 const rows=new Map(holders.map(holder=>[holder,[]]));
 try{
  for(const chunk of chunks(holders))for(const row of await many(db,FILM_CREDITS_PORTRAIT_SQL,[JSON.stringify(chunk)]))
   rows.get(row.holder)?.push({recordId:row.record_id,source:row.source,status:row.status,reference:row.reference,license:row.license,licenseUrl:row.license_url,attribution:row.attribution,observedAt:row.observed_at});
 }catch(error){if(!absentTable(error,'person_portrait_source'))return null;}
 return new Map([...rows].map(([holder,list])=>{const {recordId,...portrait}=effectivePortrait(list);return [holder,portrait];}));
}
export const UNREAD_PORTRAIT=Object.freeze({reference:null,source:null,license:null,attribution:null,licenseUrl:null,status:'unavailable'});

// The role summary of one served role: `partial` when a credit of the read lacks a name or the read did not reach every participant.
export function creditRoleState(named,unnamed,truncated){
 return {state:truncated||unnamed?'partial':named?'ready':'empty',unnamed,truncated};
}

export async function catalogFilmCredits(env,filmId){
 const db=database(env);
 if(!db)return unavailable('canonical_read_unavailable');
 try{
  const before=await authority(db);
  if(before?.mode==='legacy')return {state:'legacy'};
  if(before?.mode!=='canonical')return unavailable('person_authority_unreadable');
  const [rows]=await readBatch(db,[[SELECT_SQL,[filmId,FILM_CREDITS_ROLE_CAP+1,filmId,FILM_CREDITS_ROLE_CAP+1],'many']]);
  if(rows.some(row=>Number(row.rank)<0))return unavailable('person_authority_moved');
  const people=[],roles={},served=[];
  for(const role of ['director','actor']){
   const own=rows.filter(row=>row.role===role),view=projectCastRows(own),list=role==='director'?view.directors:view.actors;
   const ordinals=new Map(own.map(row=>[String(row.person_id),Number(row.ordinal)]));
   for(const person of list)people.push({personId:person.holder,role,ordinal:ordinals.get(person.holder),roleId:person.id,name:{value:person.name},originalName:person.original??null});
   roles[role]=creditRoleState(list.length,view.creditsUnnamed,view.creditsPartial);
   served.push(...view.holders);
  }
  const holders=[...new Set(people.map(person=>person.personId))];
  const images=await personPortraits(db,holders);
  // Names, portraits and membership must describe one state of each Person, and the authority must not have moved.
  const revisions=new Map();
  for(const chunk of chunks(holders))for(const row of await many(db,REVISION_SQL,[JSON.stringify(chunk)]))revisions.set(row.id,Number(row.revision));
  if(served.some(item=>item.name&&(revisions.get(item.id)??null)!==item.revision))return unavailable('person_moved');
  const after=await authority(db);
  if(after?.mode!==before.mode||after?.generation!==before.generation)return unavailable('person_authority_moved');
  return {state:'resolved',authority:'canonical',people:people.map(person=>({...person,portrait:images?images.get(person.personId):{...UNREAD_PORTRAIT}})),roles};
 }catch{return unavailable('canonical_read_unavailable');}
}
