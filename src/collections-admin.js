// AIR-1264: the three reads of the Admin section «Списки» (GET /api/collections/exclusions?detail=1, /history, /unsettled). Set reads of the Collections domain with the
// current Film titles from their owner; nothing is stored or written, and every write of the section is an existing command of src/collections-api.js.
import {database,many,one} from './film-person-authority.js';
import {titlesOf} from './collections-read.js';
import {notRemoved} from './film-removal-sql.js';
import {resolveItems} from './collections-import.js';
import {CollectionsError,IMPORT_PAGE_MAX,MEMBERSHIP_ROW_MAX,getCollection} from './collections-store.js';

export const UNSETTLED_PAGE=50;
const handle=env=>{const db=database(env);if(!db)throw new CollectionsError('collections_unavailable');return db;};
const bounded=(rows,max,name)=>{if(rows.length>max)throw new CollectionsError('collections_too_large',name);return rows;};

// filmId -> {title,year,removed}, one statement for the rows and one title read per chunk.
async function filmsOf(env,db,ids,readTitles){
 const out=new Map();
 if(!ids.length)return out;
 const rows=await many(db,'SELECT f.id,f.original_title,m.year,NOT ('+notRemoved('f.id')+') AS removed FROM film f LEFT JOIN film_metadata m ON m.film_id=f.id WHERE f.id IN (SELECT value FROM json_each(?))',[JSON.stringify(ids)]);
 const titles=await titlesOf(env,ids,readTitles);
 for(const row of rows)out.set(row.id,{title:titles.get(row.id)?.value??row.original_title??null,year:row.year==null?null:Number(row.year),removed:Number(row.removed)===1});
 return out;
}

// One entry per excluded Film: its global exclusion, its local ones and every collection that holds provenance for it (what a restore brings back).
export async function readExclusionBoard(env,deps={}){
 const db=handle(env);
 const global=bounded(await many(db,'SELECT film_id,origin,excluded_at FROM collection_global_exclusion ORDER BY film_id LIMIT ?',[MEMBERSHIP_ROW_MAX+1]),MEMBERSHIP_ROW_MAX,'exclusions');
 const local=bounded(await many(db,'SELECT e.collection_id,c.name,e.film_id,e.origin,e.excluded_at FROM collection_exclusion e JOIN collection c ON c.id=e.collection_id ORDER BY e.film_id,c.name,c.id LIMIT ?',[MEMBERSHIP_ROW_MAX+1]),MEMBERSHIP_ROW_MAX,'exclusions');
 const ids=[...new Set([...global,...local].map(row=>row.film_id))].sort(),json=JSON.stringify(ids);
 const held=ids.length?bounded(await many(db,'SELECT p.collection_id,c.name,p.film_id,json_group_array(p.source_key) AS sources,MAX(p.manual) AS manual FROM (SELECT collection_id,film_id,source_key,0 AS manual FROM collection_recommendation WHERE film_id IN (SELECT value FROM json_each(?))'
  +' UNION ALL SELECT collection_id,film_id,NULL,1 FROM collection_manual_addition WHERE film_id IN (SELECT value FROM json_each(?))) p JOIN collection c ON c.id=p.collection_id GROUP BY p.collection_id,p.film_id ORDER BY c.name,c.id LIMIT ?',[json,json,MEMBERSHIP_ROW_MAX+1]),MEMBERSHIP_ROW_MAX,'exclusions'):[];
 const films=await filmsOf(env,db,ids,deps.readTitles);
 const items=new Map(ids.map(id=>[id,{filmId:id,...(films.get(id)??{title:null,year:null,removed:false}),global:null,local:[],memberOf:[]}]));
 for(const row of global)items.get(row.film_id).global={origin:row.origin,excludedAt:row.excluded_at};
 for(const row of local)items.get(row.film_id).local.push({collectionId:row.collection_id,name:row.name,origin:row.origin,excludedAt:row.excluded_at});
 for(const row of held)items.get(row.film_id).memberOf.push({collectionId:row.collection_id,name:row.name,sources:JSON.parse(row.sources).filter(Boolean).sort(),manual:Number(row.manual)===1});
 return {items:[...items.values()]};
}

// The sources and the imports of one collection or of all, with each import's counts by outcome.
export async function readHistory(env,{collectionId}={}){
 const db=handle(env),only=collectionId||'';
 if(only)await getCollection(env,only);
 const sources=bounded(await many(db,'SELECT s.source_key,s.name,s.url,c.id AS collection_id,c.name AS collection_name,COUNT(*) AS n FROM collection_recommendation r JOIN collection_source s ON s.source_key=r.source_key JOIN collection c ON c.id=r.collection_id'
  +" WHERE (?='' OR r.collection_id=?) GROUP BY r.collection_id,r.source_key ORDER BY c.name,c.id,s.name,s.source_key LIMIT ?",[only,only,MEMBERSHIP_ROW_MAX+1]),MEMBERSHIP_ROW_MAX,'sources');
 const imports=await many(db,'SELECT p.*,s.name AS source_name,s.url AS source_url,c.name AS collection_name FROM collection_import p JOIN collection_source s ON s.source_key=p.source_key JOIN collection c ON c.id=p.collection_id'
  +" WHERE (?='' OR p.collection_id=?) ORDER BY p.started_at DESC,p.import_key LIMIT ?",[only,only,IMPORT_PAGE_MAX+1]);
 const shown=imports.slice(0,IMPORT_PAGE_MAX);
 const counts=await many(db,'SELECT import_key,outcome,COUNT(*) AS n FROM collection_import_item WHERE import_key IN (SELECT value FROM json_each(?)) GROUP BY import_key,outcome',[JSON.stringify(shown.map(row=>row.import_key))]);
 return {
  sources:sources.map(row=>({sourceKey:row.source_key,name:row.name,url:row.url,collectionId:row.collection_id,collectionName:row.collection_name,films:Number(row.n)})),
  imports:shown.map(row=>({importKey:row.import_key,collectionId:row.collection_id,collectionName:row.collection_name,sourceKey:row.source_key,sourceName:row.source_name,sourceUrl:row.source_url,state:row.state,startedAt:row.started_at,updatedAt:row.updated_at,
   counts:Object.fromEntries(counts.filter(count=>count.import_key===row.import_key).map(count=>[count.outcome,Number(count.n)]))})),
  more:imports.length>IMPORT_PAGE_MAX,
 };
}

// What the catalogue says about an unsettled item NOW, by the import's own identity rule; the stored outcome is not changed by it.
async function currentOf(db,item,answer,collectionId){
 // Only an item that was never processed may still be admitted: a stored refusal or mismatch is an answer, not an invitation.
 if(answer.admit)return {state:item.outcome==='pending'?'admissible':'absent'};
 if(!answer.filmId)return {state:'unidentified',reason:answer.reason};
 const film=answer.filmId;
 const row=await one(db,'SELECT CASE WHEN NOT ('+notRemoved('f.id')+") THEN 'hidden_removed'"
  +" WHEN EXISTS (SELECT 1 FROM collection_global_exclusion g WHERE g.film_id=f.id) THEN 'excluded_global'"
  +" WHEN EXISTS (SELECT 1 FROM collection_exclusion e WHERE e.film_id=f.id AND e.collection_id=?) THEN 'excluded_local'"
  +' WHEN EXISTS (SELECT 1 FROM collection_recommendation r WHERE r.collection_id=? AND r.film_id=f.id) OR EXISTS (SELECT 1 FROM collection_manual_addition a WHERE a.collection_id=? AND a.film_id=f.id) THEN \'member\''
  +" ELSE 'not_member' END AS state FROM film f WHERE f.id=?",[collectionId,collectionId,collectionId,film]);
 return {state:row?.state??'unidentified',filmId:film};
}
// Items without a Film (unresolved, refused, not yet processed) of one collection or of all, one keyset page.
export async function readUnsettled(env,{collectionId,afterImport='',afterItem=''}={},deps={}){
 const db=handle(env),only=collectionId||'';
 if(only)await getCollection(env,only);
 const rows=await many(db,'SELECT i.*,p.collection_id,p.source_key,p.state,p.started_at,s.name AS source_name,s.url AS source_url,c.name AS collection_name FROM collection_import_item i JOIN collection_import p ON p.import_key=i.import_key'
  +" JOIN collection_source s ON s.source_key=p.source_key JOIN collection c ON c.id=p.collection_id WHERE i.outcome IN ('pending','unresolved','refused') AND (?='' OR p.collection_id=?) AND (i.import_key>? OR (i.import_key=? AND i.item_key>?)) ORDER BY i.import_key,i.item_key LIMIT ?",
  [only,only,afterImport,afterImport,afterItem,UNSETTLED_PAGE+1]);
 const page=rows.slice(0,UNSETTLED_PAGE),current=[],answers=await resolveItems(db,page);
 for(const [index,row] of page.entries())current.push(await currentOf(db,row,answers[index],row.collection_id));
 const films=await filmsOf(env,db,[...new Set(current.map(entry=>entry.filmId).filter(Boolean))],deps.readTitles);
 const last=page.at(-1);
 return {
  items:page.map((row,index)=>({importKey:row.import_key,itemKey:row.item_key,outcome:row.outcome,reason:row.reason,importState:row.state,startedAt:row.started_at,collectionId:row.collection_id,collectionName:row.collection_name,sourceKey:row.source_key,sourceName:row.source_name,sourceUrl:row.source_url,
   supplied:{filmId:row.supplied_film_id,tmdbId:row.tmdb_id,externalScheme:row.external_scheme,externalValue:row.external_value,title:row.title,year:row.year==null?null:Number(row.year)},
   current:{...current[index],...(current[index].filmId?films.get(current[index].filmId):{})}})),
  next:rows.length>UNSETTLED_PAGE?{afterImport:last.import_key,afterItem:last.item_key}:null,
 };
}
