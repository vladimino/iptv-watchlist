// AIR-1264: the reads of the Admin section «Списки» (GET /api/collections/exclusions?detail=1 and /unsettled): one page of exclusions and of waiting import items, searched
// over all of them. Set reads of the Collections domain with the current Film titles from their owner; nothing is stored or written, every write is a command of src/collections-api.js.
import {database,many,one} from './film-person-authority.js';
import {titlesOf} from './collections-read.js';
import {notRemoved} from './film-removal-sql.js';
import {MATCH_KEY} from './collections-import.js';
import {CollectionsError,MEMBERSHIP_ROW_MAX,OPEN_ITEM_SQL,survivorsOf} from './collections-store.js';

export const BOARD_PAGE=20,BOARD_PAGE_MAX=200;
const handle=env=>{const db=database(env);if(!db)throw new CollectionsError('collections_unavailable');return db;};
const bounded=(rows,max,name)=>{if(rows.length>max)throw new CollectionsError('collections_too_large',name);return rows;};
const fold=text=>String(text??'').toLocaleLowerCase('ru').replace(/ё/g,'е').trim();
// -> {items, next} of `rows` from `offset`.
const pageOf=(rows,offset,limit)=>{
 const from=Number.isInteger(offset)?offset:0,size=Math.max(1,Math.min(Number.isInteger(limit)?limit:BOARD_PAGE,BOARD_PAGE_MAX));
 return {items:rows.slice(from,from+size),next:rows.length>from+size?from+size:null};
};

// A Film merged or removed later is handled by its owners: exclusion rows follow a merge, a removed Film is only said to be removed.
async function filmsOf(env,db,ids){
 const out=new Map();
 if(!ids.length)return out;
 const rows=await many(db,'SELECT f.id,f.original_title,m.year,NOT ('+notRemoved('f.id')+') AS removed FROM film f LEFT JOIN film_metadata m ON m.film_id=f.id WHERE f.id IN (SELECT value FROM json_each(?))',[JSON.stringify(ids)]);
 const titles=await titlesOf(env,ids);
 for(const row of rows)out.set(row.id,{title:titles.get(row.id)?.value??row.original_title??null,original:row.original_title??null,year:row.year==null?null:Number(row.year),removed:Number(row.removed)===1});
 return out;
}
const WAITING_FROM=' FROM collection_import_item i JOIN collection_import p ON p.import_key=i.import_key JOIN collection c ON c.id=p.collection_id'
 // A match run on the owner's behalf is not a queue of its own.
 +' WHERE '+OPEN_ITEM_SQL+" AND substr(p.import_key,1,"+MATCH_KEY.length+")<>'"+MATCH_KEY+"'";
const countWaiting=async db=>Number((await one(db,'SELECT COUNT(*) AS n'+WAITING_FROM,[]))?.n)||0;

// One row per exclusion (a global one, or one list's), by Film title. `q` is matched against the shown and the original title of every excluded Film.
export async function readExclusionPage(env,{q,offset,limit}={}){
 const db=handle(env);
 const rows=bounded(await many(db,'SELECT film_id,NULL AS collection_id,NULL AS name FROM collection_global_exclusion UNION ALL SELECT e.film_id,e.collection_id,c.name FROM collection_exclusion e JOIN collection c ON c.id=e.collection_id LIMIT ?',[MEMBERSHIP_ROW_MAX+1]),MEMBERSHIP_ROW_MAX,'exclusions');
 const films=await filmsOf(env,db,[...new Set(rows.map(row=>row.film_id))]);
 const wanted=fold(q);
 const found=rows.map(row=>({row,film:films.get(row.film_id)??{title:null,original:null,year:null,removed:false}}))
  .filter(({film})=>!wanted||fold(film.title).includes(wanted)||fold(film.original).includes(wanted))
  .sort((a,b)=>String(a.film.title??'').localeCompare(String(b.film.title??''),'ru')||a.row.film_id.localeCompare(b.row.film_id)||String(a.row.name??'').localeCompare(String(b.row.name??''),'ru'));
 const page=pageOf(found,offset,limit),ids=JSON.stringify([...new Set(page.items.map(entry=>entry.row.film_id))]);
 // The lists that hold provenance for the page's Films: what a restore brings back and where an exclusion can move to.
 const held=page.items.length?bounded(await many(db,'SELECT DISTINCT p.film_id,c.id,c.name FROM (SELECT collection_id,film_id FROM collection_recommendation WHERE film_id IN (SELECT value FROM json_each(?))'
  +' UNION ALL SELECT collection_id,film_id FROM collection_manual_addition WHERE film_id IN (SELECT value FROM json_each(?))) p JOIN collection c ON c.id=p.collection_id ORDER BY c.name,c.id LIMIT ?',[ids,ids,MEMBERSHIP_ROW_MAX+1]),MEMBERSHIP_ROW_MAX,'exclusions'):[];
 const lists=await many(db,'SELECT id,name FROM collection ORDER BY name,id',[]);
 return {
  items:page.items.map(({row,film})=>({filmId:row.film_id,title:film.title,year:film.year,removed:film.removed,scope:row.collection_id===null?'global':'list',collectionId:row.collection_id,name:row.name,
   memberOf:held.filter(list=>list.film_id===row.film_id).map(list=>({collectionId:list.id,name:list.name})),
   // Lists that hide the Film on their own, whatever the global exclusion does.
   global:rows.some(other=>other.film_id===row.film_id&&other.collection_id===null),
   hiddenIn:rows.filter(other=>other.film_id===row.film_id&&other.collection_id!==null).map(other=>({collectionId:other.collection_id,name:other.name}))})),
  next:page.next,lists:lists.map(list=>({collectionId:list.id,name:list.name})),counts:{exclusions:rows.length,unsettled:await countWaiting(db)},
 };
}

// The import items that wait for the owner: not yet a Film and not dismissed. `q` is matched against the supplied title.
export async function readUnsettled(env,{q,offset,limit}={}){
 const db=handle(env);
 const rows=bounded(await many(db,'SELECT i.import_key,i.item_key,i.outcome,i.reason,i.title,i.year,i.tmdb_id,p.collection_id,c.name'+WAITING_FROM+' ORDER BY p.started_at DESC,i.import_key,i.item_key LIMIT ?',[MEMBERSHIP_ROW_MAX+1]),MEMBERSHIP_ROW_MAX,'items');
 const wanted=fold(q),found=wanted?rows.filter(row=>fold(row.title??row.item_key).includes(wanted)):rows;
 const page=pageOf(found,offset,limit);
 const exclusions=await one(db,'SELECT (SELECT COUNT(*) FROM collection_global_exclusion)+(SELECT COUNT(*) FROM collection_exclusion) AS n',[]);
 return {
  items:page.items.map(row=>({importKey:row.import_key,itemKey:row.item_key,outcome:row.outcome,reason:row.reason,title:row.title,year:row.year==null?null:Number(row.year),tmdbId:row.tmdb_id,collectionId:row.collection_id,collectionName:row.name})),
  next:page.next,counts:{exclusions:Number(exclusions?.n)||0,unsettled:rows.length},
 };
}

// TMDB movie id -> the catalogue Film that holds it (a merged id follows its redirect).
export async function filmsByTmdb(env,tmdbIds){
 const out=new Map();
 if(!tmdbIds.length)return out;
 const db=handle(env);
 const claims=await many(db,"SELECT value,film_id FROM film_external_id WHERE scheme='tmdb' AND trusted=1 AND conflicting=0 AND value IN (SELECT value FROM json_each(?))",[JSON.stringify(tmdbIds)]);
 const survivors=await survivorsOf(db,claims.map(row=>row.film_id));
 const ids=[...new Set([...survivors.values()].filter(Boolean))];
 const removed=new Set(ids.length?(await many(db,'SELECT f.id FROM film f WHERE f.id IN (SELECT value FROM json_each(?)) AND NOT ('+notRemoved('f.id')+')',[JSON.stringify(ids)])).map(row=>row.id):[]);
 for(const row of claims){const filmId=survivors.get(row.film_id);if(filmId)out.set(row.value,{filmId,removed:removed.has(filmId)});}
 return out;
}
