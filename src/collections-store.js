// ADR 0321 (AIR-1259): the ONE writer of the Collections domain and its composition reads. The later API and MCP call these; nothing here calls TMDB or admits a Film. An owner action and a finished import publish their Event with the change (src/collection-events.js).
// Composition is derived: active members = recommendations and manual additions, minus local exclusions, global exclusions and removed Films. No membership row and no counter is stored.
// Rules: never INSERT OR REPLACE (it bypasses the guard triggers and cascades); import item changes are conditioned on the import being `open`; a read function writes nothing.
import {database,many,one} from './film-person-authority.js';
import {readSchemaFact} from './schema-fact.js';
import {notRemoved} from './film-removal-sql.js';
import {sha256Hex} from './sha256-sync.js';
import {collectionEventId,collectionEventInput,publishChange,readEventFilm} from './collection-events.js';
import {publishEvent} from './event-record-store.js';
import {readPersonalMarks} from './person-film-facts.js';

// Engineering bounds: a request past one is refused, never truncated.
export const MEMBERSHIP_ROW_MAX=20000;
export const IMPORT_ITEM_MAX=2000;
export const COLLECTION_MAX=500;
export const IMPORT_PAGE_MAX=200;
// One batch change (AIR-1324): 1000 `film:<uuid>` ids fit the 64 KiB MCP request, and one Event holds 1000 Film references inline.
export const BATCH_FILM_MAX=1000;
const ORIGINS=['site','mcp'];

export class CollectionsError extends Error{
 constructor(code,detail){super(code+(detail?': '+detail:''));this.name='CollectionsError';this.code=code;}
}
const fail=(code,detail)=>new CollectionsError(code,detail);
const handle=env=>{const db=database(env);if(!db)throw fail('collections_unavailable');return db;};
const stamp=at=>{const value=at??new Date().toISOString();if(typeof value!=='string'||value.length!==24||new Date(Date.parse(value)).toISOString()!==value)throw fail('collection_invalid','at');return value;};
const text=(value,max,name)=>{const out=typeof value==='string'?value.trim():'';if(!out||[...out].length>max)throw fail('collection_invalid',name);return out;};
const originOf=value=>{if(!ORIGINS.includes(value))throw fail('collection_invalid','origin');return value;};
const collectionIdOf=value=>{if(typeof value!=='string'||!/^collection:./.test(value)||value.length>200)throw fail('collection_invalid','collection');return value;};
const filmIdOf=value=>{if(typeof value!=='string'||!value.startsWith('film:')||value.length>300)throw fail('collection_invalid','film');return value;};

// Runs the statements as one batch.
// A referenced Film or collection that moved between the read and the batch (a merge, a delete) fails its foreign key: the batch is rolled back whole and the caller repeats it.
async function commit(db,prepared){
 try{return await db.batch(prepared);}
 catch(error){
  if(/FOREIGN KEY constraint failed/i.test(String(error?.message)+' '+String(error?.cause?.message)))throw fail('collection_write_conflict');
  throw error;
 }
}
// One batch; the answer is the number of rows each statement changed.
async function write(db,statements){
 const out=await commit(db,statements.flatMap(([sql,params])=>[db.prepare(sql).bind(...params),db.prepare('SELECT changes() AS n').bind()]));
 return statements.map((_,index)=>Number(out[index*2+1].results?.[0]?.n)||0);
}
// One statement and, when `news` answers an Event, that Event in the same batch. -> rows changed.
async function announced(env,db,statement,news){
 if(news){
  let out;
  try{out=await publishChange(env,db,statement,collectionEventInput(news));}
  catch(error){
   if(/FOREIGN KEY constraint failed/i.test(String(error?.message)+' '+String(error?.cause?.message)))throw fail('collection_write_conflict');
   throw error;
  }
  if(out!==null)return out;
 }
 return (await write(db,[statement]))[0];
}
async function requireCollection(db,id){
 const row=await one(db,'SELECT '+await columns(db)+' FROM collection WHERE id=?',[collectionIdOf(id)]);
 if(!row)throw fail('collection_unknown',id);
 return row;
}
const REDIRECT_HOPS=8;
// Merged ids resolve to their survivors, one read per hop for the whole list (redirects are kept flat by mergeFilms). -> Map(id -> survivor id, or null when no such Film).
export async function survivorsOf(db,ids){
 const at=new Map(ids.map(id=>[id,id]));
 let moving=[...at.keys()];
 for(let hop=0;moving.length&&hop<=REDIRECT_HOPS;hop++){
  const next=new Map((await many(db,'SELECT from_id,to_film_id FROM film_redirect WHERE from_id IN (SELECT value FROM json_each(?))',[JSON.stringify(moving.map(id=>at.get(id)))])).map(row=>[row.from_id,row.to_film_id]));
  moving=moving.filter(id=>next.has(at.get(id)));
  for(const id of moving)at.set(id,next.get(at.get(id)));
 }
 // A chain past the bound resolves to nothing.
 for(const id of moving)at.set(id,null);
 const held=new Set(at.size?(await many(db,'SELECT id FROM film WHERE id IN (SELECT value FROM json_each(?))',[JSON.stringify([...at.values()])])).map(row=>row.id):[]);
 for(const [id,survivor] of at)if(!held.has(survivor))at.set(id,null);
 return at;
}
async function survivorOf(db,id){
 const film=filmIdOf(id),survivor=(await survivorsOf(db,[film])).get(film);
 if(!survivor)throw fail('collection_film_unknown',id);
 return survivor;
}
// `number` is the short address of the page (migration 0129), additive: `id` stays the identity. Absent before the apply.
const shape=row=>({id:row.id,name:row.name,...(row.number==null?{}:{number:Number(row.number)}),createdAt:row.created_at,updatedAt:row.updated_at});
// The file raises the version last, after the column, the fill and the triggers; only a proven answer is kept, so an apply is seen at once.
const numbered=db=>readSchemaFact(db,'collection_number',async()=>!!await one(db,'SELECT 1 AS x FROM schema_contract WHERE id=1 AND version>=129'));
const columns=async db=>'id,name,created_at,updated_at'+(await numbered(db)?',number':'');
// The canonical id behind one address segment of `/collections/<segment>`: a number is looked up, anything else is the id itself.
export async function collectionIdAt(env,segment){
 if(segment.startsWith('collection:'))return segment;
 // Anything else is a number or names no collection («01», «0», «1.5»).
 if(!/^[1-9]\d{0,8}$/.test(segment))throw fail('collection_unknown',segment);
 const db=handle(env),row=await numbered(db)?await one(db,'SELECT id FROM collection WHERE number=?',[Number(segment)]):null;
 if(!row)throw fail('collection_unknown',segment);
 return row.id;
}
// Which of the ids exist, each with its number (null before migration 0129). -> Map(id -> number|null)
export async function readNumbers(env,ids){
 const db=handle(env),has=await numbered(db);
 const rows=await many(db,'SELECT id'+(has?',number':'')+' FROM collection WHERE id IN (SELECT value FROM json_each(?))',[JSON.stringify(ids)]);
 return new Map(rows.map(row=>[row.id,row.number==null?null:Number(row.number)]));
}

// ---- collections ----
export async function createCollection(env,{id='collection:'+crypto.randomUUID(),name,at}={}){
 const db=handle(env),key=collectionIdOf(id),title=text(name,200,'name'),now=stamp(at);
 const changed=await announced(env,db,['INSERT INTO collection (id,name,created_at,updated_at) VALUES (?,?,?,?) ON CONFLICT(id) DO NOTHING',[key,title,now,now]],{kind:'created',at:now,collectionId:key,name:title});
 const row=await requireCollection(db,key);
 if(!changed&&row.name!==title)throw fail('collection_conflict',key);
 return {changed:changed>0,collection:shape(row)};
}
export async function renameCollection(env,{id,name,at}){
 const db=handle(env),title=text(name,200,'name'),now=stamp(at);
 const before=await requireCollection(db,id);
 const changed=await announced(env,db,['UPDATE collection SET name=?,updated_at=? WHERE id=? AND name<>?',[title,now,id,title]],{kind:'renamed',at:now,collectionId:id,name:title,previousName:before.name});
 return {changed:changed>0,collection:shape(await requireCollection(db,id))};
}
// The foreign keys cascade to what the collection owns (recommendations, additions, local exclusions, imports, baseline) and to nothing else.
export async function deleteCollection(env,{id}){
 const db=handle(env);
 const before=await one(db,'SELECT name FROM collection WHERE id=?',[collectionIdOf(id)]);
 const changed=await announced(env,db,['DELETE FROM collection WHERE id=?',[id]],before&&{kind:'deleted',collectionId:id,name:before.name});
 return {changed:changed>0};
}
export async function getCollection(env,id){return shape(await requireCollection(handle(env),id));}
export async function listCollectionRows(env){
 const db=handle(env),rows=await many(db,'SELECT '+await columns(db)+' FROM collection ORDER BY id LIMIT ?',[COLLECTION_MAX+1]);
 if(rows.length>COLLECTION_MAX)throw fail('collections_too_large','collections');
 return rows.map(shape);
}

// ---- sources ----
const sourceInsert=({sourceKey,name,url},now)=>['INSERT INTO collection_source (source_key,name,url,created_at) VALUES (?,?,?,?) ON CONFLICT(source_key) DO NOTHING',[text(sourceKey,200,'sourceKey'),text(name,300,'name'),text(url,2000,'url'),now]];
// A source is one logical publication: a later edition uses the same key. The first stored name and URL stay; the stored row is returned.
export async function registerSource(env,{sourceKey,name,url,at}){
 const db=handle(env),insert=sourceInsert({sourceKey,name,url},stamp(at)),key=insert[1][0];
 const [changed]=await write(db,[insert]);
 const row=await one(db,'SELECT source_key,name,url FROM collection_source WHERE source_key=?',[key]);
 return {changed:changed>0,source:{sourceKey:row.source_key,name:row.name,url:row.url}};
}

// ---- membership ----
const VISIBILITY_SQL='SELECT CASE WHEN NOT ('+notRemoved('f.id')+") THEN 'hidden_removed'"
 +" WHEN EXISTS (SELECT 1 FROM collection_global_exclusion g WHERE g.film_id=f.id) THEN 'excluded_global'"
 +" WHEN EXISTS (SELECT 1 FROM collection_exclusion e WHERE e.film_id=f.id AND e.collection_id=?) THEN 'excluded_local'"
 +" WHEN EXISTS (SELECT 1 FROM collection_recommendation r WHERE r.collection_id=? AND r.film_id=f.id)"
 +" OR EXISTS (SELECT 1 FROM collection_manual_addition a WHERE a.collection_id=? AND a.film_id=f.id) THEN 'active'"
 +" ELSE 'not_member' END AS visibility FROM film f WHERE f.id=?";
const visibility=async(db,collectionId,filmId)=>(await one(db,VISIBILITY_SQL,[collectionId,collectionId,collectionId,filmId]))?.visibility??'not_member';

// `newsWhen` are the visibilities before the write in which it is news: an addition that stays excluded or a removal of a non-member is not.
async function change(env,{collectionId,filmId},statement,{kind,newsWhen}={}){
 const db=handle(env);
 const collection=await requireCollection(db,collectionId);
 const film=await survivorOf(db,filmId);
 const news=kind&&(!newsWhen||newsWhen.includes(await visibility(db,collectionId,film)));
 const changed=await announced(env,db,statement(film),news&&{kind,collectionId,name:collection.name,film:await readEventFilm(db,film)});
 return {changed:changed>0,filmId:film,visibility:await visibility(db,collectionId,film)};
}
// An addition never lifts an exclusion: restore is its own owner action.
export async function addManual(env,{collectionId,filmId,origin,at}){
 const by=originOf(origin),now=stamp(at);
 return change(env,{collectionId,filmId},film=>['INSERT INTO collection_manual_addition (collection_id,film_id,origin,added_at) VALUES (?,?,?,?) ON CONFLICT(collection_id,film_id) DO NOTHING',[collectionId,film,by,now]],{kind:'added',newsWhen:['not_member','active']});
}
export async function addRecommendation(env,{collectionId,filmId,sourceKey,at}){
 const source=text(sourceKey,200,'sourceKey'),now=stamp(at);
 if(!(await one(handle(env),'SELECT source_key FROM collection_source WHERE source_key=?',[source])))throw fail('collection_source_unknown',source);
 return change(env,{collectionId,filmId},film=>['INSERT INTO collection_recommendation (collection_id,film_id,source_key,added_at) VALUES (?,?,?,?) ON CONFLICT(collection_id,film_id,source_key) DO NOTHING',[collectionId,film,source,now]]);
}
// The owner's removal from one collection. Provenance is kept.
export async function excludeLocal(env,{collectionId,filmId,origin,at}){
 const by=originOf(origin),now=stamp(at);
 return change(env,{collectionId,filmId},film=>['INSERT INTO collection_exclusion (collection_id,film_id,origin,excluded_at) VALUES (?,?,?,?) ON CONFLICT(collection_id,film_id) DO NOTHING',[collectionId,film,by,now]],{kind:'excluded',newsWhen:['active']});
}
export async function restoreLocal(env,{collectionId,filmId}){
 return change(env,{collectionId,filmId},film=>['DELETE FROM collection_exclusion WHERE collection_id=? AND film_id=?',[collectionId,film]],{kind:'restored'});
}
export async function excludeGlobal(env,{filmId,origin,at}){
 const db=handle(env),by=originOf(origin),now=stamp(at),film=await survivorOf(db,filmId);
 const changed=await announced(env,db,['INSERT INTO collection_global_exclusion (film_id,origin,excluded_at) VALUES (?,?,?) ON CONFLICT(film_id) DO NOTHING',[film,by,now]],{kind:'excluded_global',at:now,film:await readEventFilm(db,film)});
 return {changed:changed>0,filmId:film};
}
// Every earlier membership returns by derivation, except where a local exclusion exists.
export async function restoreGlobal(env,{filmId}){
 const db=handle(env),film=await survivorOf(db,filmId);
 const changed=await announced(env,db,['DELETE FROM collection_global_exclusion WHERE film_id=?',[film]],{kind:'restored_global',film:await readEventFilm(db,film)});
 return {changed:changed>0,filmId:film};
}

// ---- one change over a chosen set of Films (AIR-1324) ----
// The single-Film rules applied to a list: set reads, one guarded statement, at most one Event. `write` says whether a Film's stored fact changes, `news` in which visibility before it is news.
const BATCH={
 add:{local:true,write:f=>!f.manual,news:['not_member','active'],after:f=>({...f,manual:true}),
  statement:(c,json,by,now)=>['INSERT INTO collection_manual_addition (collection_id,film_id,origin,added_at) SELECT ?,value,?,? FROM json_each(?) WHERE 1 ON CONFLICT(collection_id,film_id) DO NOTHING',[c,by,now,json]]},
 remove:{local:true,write:f=>!f.local,news:['active'],after:f=>({...f,local:true}),
  statement:(c,json,by,now)=>['INSERT INTO collection_exclusion (collection_id,film_id,origin,excluded_at) SELECT ?,value,?,? FROM json_each(?) WHERE 1 ON CONFLICT(collection_id,film_id) DO NOTHING',[c,by,now,json]]},
 restore:{local:true,write:f=>f.local,after:f=>({...f,local:false}),
  statement:(c,json)=>['DELETE FROM collection_exclusion WHERE collection_id=? AND film_id IN (SELECT value FROM json_each(?))',[c,json]]},
 exclude_global:{write:f=>!f.global,after:f=>({...f,global:true}),
  statement:(c,json,by,now)=>['INSERT INTO collection_global_exclusion (film_id,origin,excluded_at) SELECT value,?,? FROM json_each(?) WHERE 1 ON CONFLICT(film_id) DO NOTHING',[by,now,json]]},
 restore_global:{write:f=>f.global,after:f=>({...f,global:false}),
  statement:(c,json)=>['DELETE FROM collection_global_exclusion WHERE film_id IN (SELECT value FROM json_each(?))',[json]]},
};
// The order of VISIBILITY_SQL.
const standing=f=>f.removed?'hidden_removed':f.global?'excluded_global':f.local?'excluded_local':f.manual||f.recommended?'active':'not_member';
const BATCH_FACTS_SQL='SELECT f.id,f.original_title,m.year,NOT ('+notRemoved('f.id')+') AS removed,'
 +'EXISTS (SELECT 1 FROM collection_global_exclusion g WHERE g.film_id=f.id) AS global,'
 +'EXISTS (SELECT 1 FROM collection_exclusion e WHERE e.collection_id=? AND e.film_id=f.id) AS local,'
 +'EXISTS (SELECT 1 FROM collection_manual_addition a WHERE a.collection_id=? AND a.film_id=f.id) AS manual,'
 +'EXISTS (SELECT 1 FROM collection_recommendation r WHERE r.collection_id=? AND r.film_id=f.id) AS recommended'
 +' FROM film f LEFT JOIN film_metadata m ON m.film_id=f.id WHERE f.id IN (SELECT value FROM json_each(?))';
// What the change would do, reading only. An unknown Film refuses the whole list; merged ids resolve to their survivors and a Film named twice is one Film.
// -> {change,collection,resolved:[survivor per requested id],films:[{filmId,title,year,version,before,after,write,news}],size:{before,after}|null}
export async function planMembers(env,{change,collectionId,filmIds}){
 const db=handle(env),spec=Object.hasOwn(BATCH,change)?BATCH[change]:null;
 if(!spec)throw fail('collection_invalid','change');
 if(Boolean(spec.local)!==(collectionId!==undefined))throw fail('collection_invalid','collectionId');
 if(!Array.isArray(filmIds)||!filmIds.length||filmIds.length>BATCH_FILM_MAX)throw fail('collection_invalid','films');
 const requested=filmIds.map(filmIdOf);
 const collection=spec.local?await requireCollection(db,collectionId):null;
 const survivors=await survivorsOf(db,requested);
 const unknown=[...new Set(requested.filter(id=>!survivors.get(id)))];
 if(unknown.length)throw Object.assign(fail('collection_film_unknown',unknown.length+' of the list'),{filmIds:unknown});
 const resolved=requested.map(id=>survivors.get(id)),ids=[...new Set(resolved)];
 const rows=new Map((await many(db,BATCH_FACTS_SQL,[collection?.id??null,collection?.id??null,collection?.id??null,JSON.stringify(ids)])).map(row=>[row.id,row]));
 if(ids.some(id=>!rows.has(id)))throw fail('collection_write_conflict');
 const films=ids.map(filmId=>{
  const row=rows.get(filmId),facts=Object.fromEntries(['removed','global','local','manual','recommended'].map(key=>[key,Number(row[key])===1]));
  const before=standing(facts),write=spec.write(facts);
  return {filmId,title:row.original_title??null,year:row.year==null?null:Number(row.year),version:Object.values(facts).map(Number).join(''),
   before,after:write?standing(spec.after(facts)):before,write,news:write&&(!spec.news||spec.news.includes(before))};
 });
 let size=null;
 if(collection){
  const held=(await readActiveMembers(env,[collection.id])).get(collection.id).length;
  size={before:held,after:held+films.reduce((sum,film)=>sum+(film.after==='active')-(film.before==='active'),0)};
 }
 return {change,collection:collection&&shape(collection),resolved,films,size};
}
const IDENTITY_SQL="SELECT film_id,scheme,value FROM film_external_id WHERE film_id IN (SELECT value FROM json_each(?)) AND trusted=1 AND conflicting=0 AND scheme IN ('letterboxd','tmdb')";
// Writes the plan: every changed Film and the one Event in one D1 batch, or nothing. The statement must change exactly the planned rows, else a concurrent write won and the call is refused.
export async function applyMembers(env,plan,{origin,at}={}){
 const db=handle(env),by=originOf(origin),now=stamp(at),spec=BATCH[plan.change];
 const writing=plan.films.filter(film=>film.write),changedFilmIds=writing.map(film=>film.filmId);
 const out={changed:writing.length>0,change:plan.change,collectionId:plan.collection?.id??null,changedFilmIds,unchangedFilmIds:plan.films.filter(film=>!film.write).map(film=>film.filmId),size:plan.size};
 if(!writing.length)return out;
 const statement=spec.statement(plan.collection?.id,JSON.stringify(changedFilmIds),by,now),news=writing.filter(film=>film.news);
 if(news.length){
  const identity=new Map();
  for(const row of await many(db,IDENTITY_SQL,[JSON.stringify(news.map(film=>film.filmId))]))identity.set(row.film_id,{...identity.get(row.film_id),[row.scheme]:row.value});
  const input=collectionEventInput({at:now,kind:'batch',...(plan.collection?{collectionId:plan.collection.id,name:plan.collection.name}:{}),change:plan.change,count:news.length,
   films:news.map(film=>({filmId:film.filmId,lid:identity.get(film.filmId)?.letterboxd??null,tmdb:identity.get(film.filmId)?.tmdb??null,title:film.title,year:film.year}))});
  let published;
  try{published=await publishChange(env,db,statement,input,writing.length);}
  catch(error){
   if(/FOREIGN KEY constraint failed/i.test(String(error?.message)+' '+String(error?.cause?.message)))throw fail('collection_write_conflict');
   throw error;
  }
  if(published===0)throw fail('collection_write_conflict');
  if(published!==null)return out;
 }
 await write(db,[statement]);
 return out;
}

// AIR-1264: one exclusion moved between one list and everywhere, in one batch with one Event. `scope` 'global' turns the local exclusion of `collectionId` into the global one;
// 'list' turns the global exclusion into a local one there. Recommendations and additions are untouched and other local exclusions stay. Without the exclusion it moves from, nothing changes.
export async function moveExclusion(env,{filmId,collectionId,scope,origin,at}){
 const db=handle(env),by=originOf(origin),now=stamp(at);
 if(!['global','list'].includes(scope))throw fail('collection_invalid','scope');
 const collection=await requireCollection(db,collectionId),film=await survivorOf(db,filmId);
 const local=['FROM collection_exclusion WHERE collection_id=? AND film_id=?',[collectionId,film]],global=['FROM collection_global_exclusion WHERE film_id=?',[film]];
 const toGlobal=scope==='global',from=toGlobal?local:global,to=toGlobal?global:local;
 // Two exclusions of one Film are independent decisions: a move never lands on an existing one, which would destroy the moved one without a trace.
 // The new exclusion is written first, only while the old one stands and the new place is free; then the old one goes, in the same batch.
 const insert=toGlobal
  ?['INSERT INTO collection_global_exclusion (film_id,origin,excluded_at) SELECT ?,?,? WHERE EXISTS (SELECT 1 '+from[0]+') AND NOT EXISTS (SELECT 1 '+to[0]+')',[film,by,now,...from[1],...to[1]]]
  :['INSERT INTO collection_exclusion (collection_id,film_id,origin,excluded_at) SELECT ?,?,?,? WHERE EXISTS (SELECT 1 '+from[0]+') AND NOT EXISTS (SELECT 1 '+to[0]+')',[collectionId,film,by,now,...from[1],...to[1]]];
 const prepare=([sql,params])=>db.prepare(sql).bind(...params);
 const news=toGlobal?{kind:'excluded_global'}:{kind:'excluded',collectionId,name:collection.name,fromGlobal:true};
 const done=changed=>({changed,filmId:film,scope});
 const refused=async()=>({...done(false),reason:await one(db,'SELECT 1 AS held '+from[0],from[1])?'already_excluded':'no_exclusion'});
 try{
  await publishEvent(env,collectionEventInput({...news,at:now,film:await readEventFilm(db,film)}),{witness:[prepare(insert),prepare(['DELETE '+from[0],from[1]])]});
  return done(true);
 }catch(error){
  if(error?.code==='event_witness_unmatched')return refused();
  if(!['event_authority_legacy','event_record_schema_absent'].includes(error?.code))throw error;
 }
 // Without Events: the delete runs only if the insert just before it wrote its row.
 const [,removed]=await write(db,[insert,['DELETE '+from[0]+' AND changes()=1',from[1]]]);
 return removed>0?done(true):refused();
}

// ---- composition reads ----
// AIR-1262: the stored standing of a page of search results in one collection, for the picker: one set read, nothing written. An id the catalogue does not know is left out.
// `personal` is the owner's watched mark and own rating (person-film-facts.js, never a forecast), read as one set for the page; unread is `unavailable`, never unmarked.
export const STANDING_MAX=50;
export async function readStanding(env,{collectionId,filmIds}){
 const db=handle(env),collection=await requireCollection(db,collectionId);
 if(!Array.isArray(filmIds)||!filmIds.length||filmIds.length>STANDING_MAX)throw fail('collection_invalid','films');
 const requested=filmIds.map(filmIdOf),survivors=await survivorsOf(db,requested);
 const ids=[...new Set(requested.map(id=>survivors.get(id)).filter(Boolean))];
 const rows=new Map((ids.length?await many(db,BATCH_FACTS_SQL,[collection.id,collection.id,collection.id,JSON.stringify(ids)]):[]).map(row=>[row.id,row]));
 const personal=await readPersonalMarks(env,[...rows.keys()]);
 const films=requested.flatMap(filmId=>{
  const row=rows.get(survivors.get(filmId));
  return row?[{filmId,...Object.fromEntries(['removed','global','local','manual','recommended'].map(key=>[key,Number(row[key])===1])),personal:personal.get(row.id)}]:[];
 });
 return {collectionId:collection.id,films};
}

// AIR-1263: every collection with this Film's standing in it, for the Film page. `active`, `excluded_local` or `not_member`; a global exclusion is the Film's own flag. Reads only.
const FILM_SQL=has=>'SELECT c.id,c.name,'+(has?'c.number,':'')+'EXISTS (SELECT 1 FROM collection_exclusion e WHERE e.collection_id=c.id AND e.film_id=?) AS excluded,'
 +'(EXISTS (SELECT 1 FROM collection_recommendation r WHERE r.collection_id=c.id AND r.film_id=?) OR EXISTS (SELECT 1 FROM collection_manual_addition a WHERE a.collection_id=c.id AND a.film_id=?)) AS member'
 +' FROM collection c ORDER BY c.id LIMIT ?';
export async function readFilmMemberships(env,{filmId}){
 const db=handle(env),film=await survivorOf(db,filmId);
 const rows=await many(db,FILM_SQL(await numbered(db)),[film,film,film,COLLECTION_MAX+1]);
 if(rows.length>COLLECTION_MAX)throw fail('collections_too_large','collections');
 const flags=await one(db,'SELECT EXISTS (SELECT 1 FROM collection_global_exclusion WHERE film_id=?) AS excluded, NOT ('+notRemoved('f.id')+') AS removed FROM film f WHERE f.id=?',[film,film]);
 const globallyExcluded=Number(flags?.excluded)===1,removed=Number(flags?.removed)===1;
 const state=row=>Number(row.excluded)===1?'excluded_local':Number(row.member)===1?'active':'not_member';
 return {filmId:film,globallyExcluded,removed,collections:rows.map(row=>({id:row.id,name:row.name,...(row.number==null?{}:{number:Number(row.number)}),state:state(row)}))};
}
const MEMBERS_SQL='WITH m AS (SELECT collection_id,film_id,source_key,0 AS manual,added_at FROM collection_recommendation WHERE collection_id IN (SELECT value FROM json_each(?))'
 +' UNION ALL SELECT collection_id,film_id,NULL,1,added_at FROM collection_manual_addition WHERE collection_id IN (SELECT value FROM json_each(?)))'
 +' SELECT m.collection_id,m.film_id,json_group_array(m.source_key) AS sources,MAX(m.manual) AS manual,MIN(m.added_at) AS added_at FROM m'
 +' WHERE NOT EXISTS (SELECT 1 FROM collection_exclusion e WHERE e.collection_id=m.collection_id AND e.film_id=m.film_id)'
 +' AND NOT EXISTS (SELECT 1 FROM collection_global_exclusion g WHERE g.film_id=m.film_id)'
 +' AND '+notRemoved('m.film_id')
 +' GROUP BY m.collection_id,m.film_id ORDER BY m.collection_id,m.film_id LIMIT ?';
// The active members of the given collections, one statement: -> Map(collectionId -> [{filmId,sources:[sourceKey],manual,addedAt}]).
export async function readActiveMembers(env,collectionIds){
 const out=new Map(collectionIds.map(id=>[collectionIdOf(id),[]]));
 if(!out.size)return out;
 const json=JSON.stringify([...out.keys()]);
 const rows=await many(handle(env),MEMBERS_SQL,[json,json,MEMBERSHIP_ROW_MAX+1]);
 if(rows.length>MEMBERSHIP_ROW_MAX)throw fail('collections_too_large','members');
 for(const row of rows)out.get(row.collection_id).push({filmId:row.film_id,sources:JSON.parse(row.sources).filter(Boolean).sort(),manual:Number(row.manual)===1,addedAt:row.added_at});
 return out;
}
// Everything the owner's restore needs: the local exclusions of one collection and the global ones.
export async function readExclusions(env,{collectionId}={}){
 const db=handle(env);
 if(collectionId!==undefined)await requireCollection(db,collectionId);
 const local=collectionId===undefined?[]:await many(db,'SELECT film_id,origin,excluded_at FROM collection_exclusion WHERE collection_id=? ORDER BY film_id LIMIT ?',[collectionId,MEMBERSHIP_ROW_MAX+1]);
 const global=await many(db,'SELECT film_id,origin,excluded_at FROM collection_global_exclusion ORDER BY film_id LIMIT ?',[MEMBERSHIP_ROW_MAX+1]);
 if(local.length>MEMBERSHIP_ROW_MAX||global.length>MEMBERSHIP_ROW_MAX)throw fail('collections_too_large','exclusions');
 const of=row=>({filmId:row.film_id,origin:row.origin,excludedAt:row.excluded_at});
 return {local:local.map(of),global:global.map(of)};
}

// ---- imports (storage of items and outcomes; identity resolution by trusted id and admission belong to the import API, AIR-1260) ----
const ITEM_FIELDS=['itemKey','filmId','tmdbId','externalScheme','externalValue','title','year'];
function itemsOf(items){
 if(!Array.isArray(items)||!items.length||items.length>IMPORT_ITEM_MAX)throw fail('collection_invalid','items');
 const seen=new Set();
 return items.map(item=>{
  const key=text(item?.itemKey,200,'itemKey');
  if(seen.has(key))throw fail('collection_invalid','duplicate itemKey');
  seen.add(key);
  return Object.fromEntries(ITEM_FIELDS.map(field=>[field,field==='itemKey'?key:item[field]??null]));
 }).sort((a,b)=>a.itemKey<b.itemKey?-1:1);
}
const importShape=row=>({importKey:row.import_key,collectionId:row.collection_id,sourceKey:row.source_key,state:row.state,startedAt:row.started_at,updatedAt:row.updated_at});
const itemShape=row=>({itemKey:row.item_key,outcome:row.outcome,filmId:row.film_id,sourceIsNew:row.source_is_new===null?null:Number(row.source_is_new)===1,reason:row.reason,
 supplied:{filmId:row.supplied_film_id,tmdbId:row.tmdb_id,externalScheme:row.external_scheme,externalValue:row.external_value,title:row.title,year:row.year===null?null:Number(row.year)}});
const importRow=(db,key)=>one(db,'SELECT * FROM collection_import WHERE import_key=?',[key]);
const itemRow=(db,key,item)=>one(db,'SELECT * FROM collection_import_item WHERE import_key=? AND item_key=?',[key,item]);

// D1 takes at most 2,000,000 bytes in one bound value: the items travel in several statements of the one batch.
const ITEM_JSON_BYTES=500000;
function itemChunks(list){
 const out=[];let part=[],size=2;
 for(const item of list){
  const bytes=new TextEncoder().encode(JSON.stringify(item)).byteLength+1;
  if(part.length&&size+bytes>ITEM_JSON_BYTES){out.push(JSON.stringify(part));part=[];size=2;}
  part.push(item);size+=bytes;
 }
 out.push(JSON.stringify(part));
 return out;
}
// Idempotent by key: the same content answers the stored import (whatever its state), a different content is refused. Items are stored before anything is resolved.
// `source` registers the publication in the same batch, so a refused import leaves no source behind.
export async function openImport(env,{importKey,collectionId,sourceKey:known,source,items,at}){
 const db=handle(env),key=text(importKey,200,'importKey'),list=itemsOf(items),now=stamp(at);
 await requireCollection(db,collectionId);
 const insert=source&&sourceInsert(source,now),sourceKey=insert?insert[1][0]:known;
 if(!insert&&!(await one(db,'SELECT source_key FROM collection_source WHERE source_key=?',[sourceKey])))throw fail('collection_source_unknown',sourceKey);
 const digest=sha256Hex(JSON.stringify({collectionId,sourceKey,items:list}));
 const held=await importRow(db,key);
 if(held&&held.content_digest!==digest)throw fail('collection_import_conflict',key);
 let changed;
 try{
  [changed]=(await write(db,[
   ...(insert?[insert]:[]),
   ['INSERT INTO collection_import (import_key,collection_id,source_key,content_digest,started_at,updated_at) VALUES (?,?,?,?,?,?) ON CONFLICT(import_key) DO NOTHING',[key,collectionId,sourceKey,digest,now,now]],
   ...itemChunks(list).map(json=>["INSERT INTO collection_import_item (import_key,item_key,supplied_film_id,tmdb_id,external_scheme,external_value,title,year) SELECT ?,json_extract(value,'$.itemKey'),json_extract(value,'$.filmId'),json_extract(value,'$.tmdbId'),json_extract(value,'$.externalScheme'),json_extract(value,'$.externalValue'),json_extract(value,'$.title'),json_extract(value,'$.year') FROM json_each(?) WHERE EXISTS (SELECT 1 FROM collection_import WHERE import_key=? AND state='open' AND content_digest=?) ON CONFLICT(import_key,item_key) DO NOTHING",[key,json,key,digest]]),
  ])).slice(insert?1:0);
 }catch(error){
  if(/constraint failed|cannot store/i.test(String(error?.message)))throw fail('collection_invalid','items');
  throw error;
 }
 const row=await importRow(db,key);
 if(row.content_digest!==digest)throw fail('collection_import_conflict',key);
 return {changed:changed>0,import:importShape(row)};
}
const touch=(importKey,now)=>["UPDATE collection_import SET updated_at=? WHERE import_key=? AND state='open'",[now,importKey]];
const SETTLE_SQL='UPDATE collection_import_item SET film_id=s.film,outcome=s.outcome,source_is_new=CASE WHEN s.outcome=\'already_member\' THEN s.new_source END FROM ('
 +'SELECT f.id AS film,CASE WHEN NOT ('+notRemoved('f.id')+") THEN 'hidden_removed'"
 +" WHEN EXISTS (SELECT 1 FROM collection_global_exclusion g WHERE g.film_id=f.id) THEN 'excluded_global'"
 +" WHEN EXISTS (SELECT 1 FROM collection_exclusion e WHERE e.collection_id=p.collection_id AND e.film_id=f.id) THEN 'excluded_local'"
 +" WHEN EXISTS (SELECT 1 FROM collection_recommendation r WHERE r.collection_id=p.collection_id AND r.film_id=f.id)"
 +" OR EXISTS (SELECT 1 FROM collection_manual_addition a WHERE a.collection_id=p.collection_id AND a.film_id=f.id) THEN 'already_member'"
 +" ELSE 'added' END AS outcome,"
 +'NOT EXISTS (SELECT 1 FROM collection_recommendation r WHERE r.collection_id=p.collection_id AND r.film_id=f.id AND r.source_key=p.source_key) AS new_source'
 +" FROM collection_import p,film f WHERE p.import_key=? AND p.state='open' AND f.id=?) s"
 +" WHERE collection_import_item.import_key=? AND collection_import_item.item_key=? AND collection_import_item.outcome='pending'";
const RECOMMEND_ITEM_SQL='INSERT INTO collection_recommendation (collection_id,film_id,source_key,added_at) SELECT p.collection_id,i.film_id,p.source_key,? FROM collection_import_item i JOIN collection_import p ON p.import_key=i.import_key'
 +" WHERE i.import_key=? AND i.item_key=? AND i.film_id=? AND p.state='open' ON CONFLICT(collection_id,film_id,source_key) DO NOTHING";
const REJECT_SQL="UPDATE collection_import_item SET outcome=?,reason=? WHERE import_key=? AND item_key=? AND outcome='pending' AND EXISTS (SELECT 1 FROM collection_import WHERE import_key=? AND state='open')";
// How many items one settling batch carries, at most two statements each.
export const SETTLE_CHUNK=25;
const itemRows=async(db,importKey,keys)=>new Map((await many(db,'SELECT * FROM collection_import_item WHERE import_key=? AND item_key IN (SELECT value FROM json_each(?))',[importKey,JSON.stringify(keys)])).map(row=>[row.item_key,row]));
// One batch for the items of one chunk: set reads, then each pending item's own guarded statements in order (a later item of the same Film sees the earlier one).
async function settleChunk(db,importKey,entries,now){
 const parent=await importRow(db,importKey);
 if(!parent)throw fail('collection_import_unknown',importKey);
 const keys=entries.map(entry=>entry.itemKey),rows=await itemRows(db,importKey,keys);
 // A settled item answers its stored outcome, so a retried call repeats nothing.
 const open=entries.filter(entry=>{const row=rows.get(entry.itemKey);if(!row)throw fail('collection_import_item_unknown',entry.itemKey);return row.outcome==='pending';});
 if(open.length&&parent.state!=='open')throw fail('collection_import_closed',importKey);
 const named=open.filter(entry=>entry.filmId!==undefined),films=await survivorsOf(db,named.map(entry=>filmIdOf(entry.filmId)));
 const found=[...new Set([...films.values()].filter(Boolean))];
 const years=new Map(found.length?(await many(db,'SELECT film_id,year FROM film_metadata WHERE film_id IN (SELECT value FROM json_each(?))',[JSON.stringify(found)])).map(row=>[row.film_id,row.year]):[]);
 const statements=[],unknown=new Set();
 for(const {itemKey,filmId,outcome,reason} of open){
  const reject=(as,why)=>statements.push([REJECT_SQL,[as,why,importKey,itemKey,importKey]]);
  if(filmId===undefined){reject(outcome,reason);continue;}
  const film=films.get(filmId),supplied=rows.get(itemKey).year,year=years.get(film);
  if(!film)unknown.add(itemKey);
  else if(supplied!==null&&year!=null&&Math.abs(Number(supplied)-Number(year))>1)reject('unresolved','year_mismatch');
  else statements.push([SETTLE_SQL,[importKey,film,importKey,itemKey]],[RECOMMEND_ITEM_SQL,[now,importKey,itemKey,film]]);
 }
 if(statements.length)await commit(db,[...statements,touch(importKey,now)].map(([sql,params])=>db.prepare(sql).bind(...params)));
 const after=statements.length?await itemRows(db,importKey,keys):rows;
 return entries.map(({itemKey})=>({...itemShape(after.get(itemKey)),...(unknown.has(itemKey)?{error:'collection_film_unknown'}:{})}));
}
// Ends items: [{itemKey, filmId}] with their resolved Films, [{itemKey, outcome: unresolved|refused, reason}] without one. Outcome and recommendation commit together; excluded and removed
// Films still record the recommendation. Each item keeps its own guards; a refused batch writes nothing and its items are written one by one. -> the stored items in the order asked;
// one that stayed pending in a longer list carries `error`, a list of one throws it.
export async function settleImportItems(env,{importKey,entries,at}){
 const db=handle(env),now=stamp(at);
 const list=entries.map(entry=>{
  if(entry.filmId!==undefined)return {itemKey:entry.itemKey,filmId:filmIdOf(entry.filmId)};
  if(!['unresolved','refused'].includes(entry.outcome))throw fail('collection_invalid','outcome');
  return {itemKey:entry.itemKey,outcome:entry.outcome,reason:text(entry.reason,200,'reason')};
 });
 const out=[];
 for(let start=0;start<list.length;start+=SETTLE_CHUNK){
  const chunk=list.slice(start,start+SETTLE_CHUNK);
  try{out.push(...await settleChunk(db,importKey,chunk,now));}
  catch(error){
   if(chunk.length===1||error?.code==='collection_import_closed')throw error;
   for(const entry of chunk){
    try{out.push(...await settleChunk(db,importKey,[entry],now));}
    catch(alone){
     if(alone?.code==='collection_import_closed')throw alone;
     out.push({itemKey:entry.itemKey,outcome:'pending',error:typeof alone?.code==='string'?alone.code:'failed'});
    }
   }
  }
 }
 if(list.length===1&&out[0].error)throw fail(out[0].error,list[0].itemKey);
 return out;
}
// One Event per import that added a Film or a source to one. The counts are those at the moment the import ends.
async function importNews(db,importKey,state,now){
 const parent=await one(db,'SELECT i.collection_id,i.state,i.started_at,c.name,s.name AS source FROM collection_import i JOIN collection c ON c.id=i.collection_id JOIN collection_source s ON s.source_key=i.source_key WHERE i.import_key=?',[importKey]);
 if(parent?.state!=='open')return null;
 const rows=await many(db,'SELECT outcome,COUNT(*) AS n,COALESCE(SUM(source_is_new),0) AS fresh FROM collection_import_item WHERE import_key=? GROUP BY outcome',[importKey]);
 const of=outcome=>Number(rows.find(row=>row.outcome===outcome)?.n)||0;
 const counts={added:of('added'),sourceAdded:Number(rows.find(row=>row.outcome==='already_member')?.fresh)||0,excluded:of('excluded_local')+of('excluded_global'),
  hidden:of('hidden_removed'),unresolved:of('unresolved'),refused:of('refused'),pending:of('pending')};
 if((state==='processed'&&counts.pending)||!(counts.added||counts.sourceAdded))return null;
 return {kind:'imported',id:collectionEventId('import',importKey,parent.started_at),at:now,collectionId:parent.collection_id,name:parent.name,source:parent.source,counts};
}
// ---- the owner's answer to an item without a Film (AIR-1264) ----
// The marker of «Не фильм»: a refusal by the owner, so no new column is needed. Items it marks leave the queue.
export const OWNER_DISMISSED='owner_not_film';
export const OPEN_ITEM_SQL="i.outcome IN ('pending','unresolved','refused') AND COALESCE(i.reason,'')<>'"+OWNER_DISMISSED+"'";
export async function readImportItem(env,{importKey,itemKey}){
 const row=await one(handle(env),'SELECT i.*,p.collection_id,p.source_key,p.state,s.name AS source_name,s.url AS source_url,c.name AS collection_name,('+OPEN_ITEM_SQL+') AS waiting FROM collection_import_item i'
  +' JOIN collection_import p ON p.import_key=i.import_key JOIN collection_source s ON s.source_key=p.source_key JOIN collection c ON c.id=p.collection_id WHERE i.import_key=? AND i.item_key=?',[importKey,itemKey]);
 if(!row)throw fail('collection_import_item_unknown',itemKey);
 return {collectionId:row.collection_id,collectionName:row.collection_name,source:{sourceKey:row.source_key,name:row.source_name,url:row.source_url},parentState:row.state,waiting:Number(row.waiting)===1,
  tmdbId:row.tmdb_id,title:row.title,year:row.year===null?null:Number(row.year),outcome:row.outcome,filmId:row.film_id,sourceIsNew:row.source_is_new,reason:row.reason};
}
// Ends a still waiting item with the owner's answer, whatever the state of its import: either `ended` (the stored result of the same Film's own import) or the refusal «Не фильм». -> rows changed.
export async function answerImportItem(env,{importKey,itemKey,ended,at}){
 const db=handle(env),now=stamp(at);
 const set=ended?[ended.filmId,ended.outcome,ended.sourceIsNew,null]:[null,'refused',null,OWNER_DISMISSED];
 const [changed]=await write(db,[['UPDATE collection_import_item AS i SET film_id=?,outcome=?,source_is_new=?,reason=? WHERE i.import_key=? AND i.item_key=? AND '+OPEN_ITEM_SQL,[...set,importKey,itemKey]],touch(importKey,now)]);
 // An open import whose last waiting item this was is processed.
 try{await finishImport(env,{importKey,state:'processed'});}
 catch(error){if(!['collection_import_pending','collection_import_closed'].includes(error?.code))throw error;}
 return changed;
}

// `processed` needs every item ended; `closed` ends an open import as it is. Both are final.
export async function finishImport(env,{importKey,state,at}){
 const db=handle(env),now=stamp(at);
 if(!['processed','closed'].includes(state))throw fail('collection_invalid','state');
 const pending=state==='processed'?" AND NOT EXISTS (SELECT 1 FROM collection_import_item i WHERE i.import_key=collection_import.import_key AND i.outcome='pending')":'';
 // With nothing to announce the closing UPDATE must still find nothing added: an item settled in between sends this call round again, so its Event is not lost.
 const quiet=" AND NOT EXISTS (SELECT 1 FROM collection_import_item i WHERE i.import_key=collection_import.import_key AND (i.outcome='added' OR (i.outcome='already_member' AND i.source_is_new=1)))";
 let changed,row;
 for(let attempt=0;attempt<3;attempt++){
  const news=await importNews(db,importKey,state,now);
  changed=await announced(env,db,["UPDATE collection_import SET state=?,updated_at=? WHERE import_key=? AND state='open'"+pending+(news?'':quiet),[state,now,importKey]],news);
  row=await importRow(db,importKey);
  if(changed>0||row?.state!=='open')break;
 }
 if(!row)throw fail('collection_import_unknown',importKey);
 if(row.state!==state)throw fail(row.state==='open'?'collection_import_pending':'collection_import_closed',importKey);
 return {changed:changed>0,import:importShape(row)};
}
// The import, its counts by outcome and one keyset page of items.
export async function readImport(env,{importKey,outcome,after='',limit=100}){
 const db=handle(env),size=Math.max(1,Math.min(Math.trunc(Number(limit))||100,IMPORT_PAGE_MAX));
 const row=await importRow(db,importKey);
 if(!row)throw fail('collection_import_unknown',importKey);
 const counts=await many(db,'SELECT outcome,COUNT(*) AS n FROM collection_import_item WHERE import_key=? GROUP BY outcome',[importKey]);
 const items=outcome===undefined
  ?await many(db,'SELECT * FROM collection_import_item WHERE import_key=? AND item_key>? ORDER BY item_key LIMIT ?',[importKey,after,size])
  :await many(db,'SELECT * FROM collection_import_item WHERE import_key=? AND outcome=? AND item_key>? ORDER BY item_key LIMIT ?',[importKey,outcome,after,size]);
 return {import:importShape(row),counts:Object.fromEntries(counts.map(item=>[item.outcome,Number(item.n)])),items:items.map(itemShape),next:items.length===size?items.at(-1).item_key:null};
}

// ---- source and import reads ----
// The sources that recommended something into a collection, with the number of distinct Films each recommended.
export async function readSources(env,{collectionId}){
 const db=handle(env);
 await requireCollection(db,collectionId);
 const rows=await many(db,'SELECT s.source_key,s.name,s.url,COUNT(*) AS n FROM collection_recommendation r JOIN collection_source s ON s.source_key=r.source_key WHERE r.collection_id=? GROUP BY r.source_key ORDER BY r.source_key LIMIT ?',[collectionId,IMPORT_PAGE_MAX+1]);
 if(rows.length>IMPORT_PAGE_MAX)throw fail('collections_too_large','sources');
 return rows.map(row=>({sourceKey:row.source_key,name:row.name,url:row.url,films:Number(row.n)}));
}
// The newest imports of a collection. `more` says that older ones exist.
export async function readImportList(env,{collectionId}){
 const db=handle(env);
 await requireCollection(db,collectionId);
 const rows=await many(db,'SELECT * FROM collection_import WHERE collection_id=? ORDER BY started_at DESC,import_key LIMIT ?',[collectionId,IMPORT_PAGE_MAX+1]);
 return {items:rows.slice(0,IMPORT_PAGE_MAX).map(importShape),more:rows.length>IMPORT_PAGE_MAX};
}
