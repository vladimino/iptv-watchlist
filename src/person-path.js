// AIR-1317: the address `/person/<tmdb number>-<latin name>` for a SET of Persons, so that every link of the site is the canonical one from the start.
// One person's address (src/person-page-route.js) is read by this same code. Every Person list is one JSON bind: at most three statements per PERSON_PATH_CHUNK ids,
// never one per Person. Reads only; nothing is stored (docs/reference/api/catalog.md, «Person page addresses»).
import {database,many,PERSON_NAME_FACTS_SQL,PERSON_ORIGINAL_SQL} from './film-person-authority.js';
import {holderSql} from './canonical-person-key.js';
import {declaredLanguage} from './localization-resolution.js';
import {nameFactOf,NAME_FACT_COLUMNS,originalName,projectAliases} from './domain/canonical-person-read-model.js';

export const PERSON_PATH_CHUNK=10000;
const CYRILLIC=/\p{Script=Cyrillic}/u,LATIN=/\p{Script=Latin}/u;
const latinText=value=>typeof value==='string'&&LATIN.test(value)&&!CYRILLIC.test(value);
export function latinNameOf(original,aliases){
 if(latinText(original))return original;
 const latin=(aliases||[]).filter(item=>item&&item.type!=='unverified'&&(item.kind||'name')==='name'&&latinText(item.value));
 return (latin.find(item=>item.type!=='aka')||latin[0])?.value??null;
}
export const nameSlug=value=>String(value??'').normalize('NFKD').replace(/[\u0300-\u036f]/g,'').toLowerCase().replace(/['’]/g,'').replace(/[^a-z0-9]+/g,'-').replace(/^-+|-+$/g,'').slice(0,80).replace(/-+$/,'');

const SLUG_RECORD=/^person:(?:actor|director)\/([a-z0-9_-]+)$/;
const IDS='(SELECT value AS id FROM json_each(?))';
// The numbers each Person has, with the Person holding each by the one holder rule (ADR 0242), and the original name of the Person.
const numbersSql=ids=>'SELECT k.person_id AS person_id,k.value AS value,'+holderSql('k')+' AS holder,'+PERSON_ORIGINAL_SQL('k.person_id')+' AS original FROM ('
 +"SELECT i.id AS person_id,'tmdb_person' AS scheme,e.value AS value FROM "+ids+" i CROSS JOIN person_record r ON r.person_id=i.id CROSS JOIN person_record_external_id e ON e.record_id=r.record_id WHERE e.scheme='tmdb_person' AND e.trusted=1 AND e.conflicting=0"
 +" UNION SELECT i.id,'tmdb_person',substr(r.record_id,instr(r.record_id,'/')+1) FROM "+ids+" i CROSS JOIN person_record r ON r.person_id=i.id WHERE r.record_id GLOB 'person:tmdb_actor/*' OR r.record_id GLOB 'person:tmdb_director/*') k";
export const PERSON_NUMBERS_SQL=numbersSql(IDS);
export const PERSON_RECORDS_SQL='SELECT r.person_id AS person_id,r.record_id AS record_id FROM json_each(?) j CROSS JOIN person_record r ON r.person_id=j.value ORDER BY r.person_id,r.record_id';
// Only for an original name that is not Latin: the stored aliases and the name facts, from which the Person page picks its Latin name.
const latinSql=people=>'SELECT j.value AS person_id,'+PERSON_NAME_FACTS_SQL('j.value')+' AS name_facts,(SELECT json_group_array(json_array(t.record_id,t.kind,t.value,t.source,t.type)) FROM (SELECT a.record_id,a.kind,a.value,a.source,a.type FROM person_record m INNER JOIN person_record_alias a ON a.record_id=m.record_id WHERE m.person_id=j.value ORDER BY a.record_id,a.kind,a.value,a.source LIMIT 400) t) AS aliases FROM '+people;
export const PERSON_LATIN_SQL=latinSql('json_each(?) j');
// Both reads keyed by a Film (its directors and actors), so the Film page sends them in its one batch. The second takes the Persons with no name in a record or with a
// Cyrillic original; any other one it misses is read after the batch.
const FILM_PEOPLE="(SELECT DISTINCT m.person_id AS value FROM film_person_credit_record c CROSS JOIN person_record m ON m.record_id=c.record_id WHERE c.film_id=? AND c.role IN ('director','actor'))";
export const filmPersonPathSpecs=filmId=>[
 [numbersSql(FILM_PEOPLE.replace('AS value','AS id')),[filmId,filmId],'many'],
 [latinSql(FILM_PEOPLE+" j WHERE COALESCE(json_extract("+PERSON_ORIGINAL_SQL('j.value')+",'$[0]'),'') NOT GLOB '*[A-Za-z]*'"),[filmId],'many'],
];

function latinOf(original,row){
 const first=original===null?null:JSON.parse(original),spelled=first?originalName([{kind:'name',value:first[0],type:first[1],recordId:first[2]}]):null;
 if(latinText(spelled))return spelled;
 if(!row)return null;
 const facts=JSON.parse(row.name_facts).map(item=>nameFactOf(Object.fromEntries(NAME_FACT_COLUMNS.map((key,index)=>[key,item[index]])),declaredLanguage));
 const aliases=JSON.parse(row.aliases).map(([recordId,kind,value,source,type])=>({recordId,kind,value,source,type}));
 return latinNameOf(spelled,projectAliases({aliases,facts,preferred:{value:null}}));
}

async function chunkOf(env,ids,names,found,prefetched,read=[]){
 const db=database(env),list=JSON.stringify(ids),numbers=new Map(),originals=new Map();
 for(const row of prefetched??await many(db,PERSON_NUMBERS_SQL,[list,list])){
  originals.set(row.person_id,row.original);
  if(row.holder!==row.person_id||!/^[1-9]\d{0,11}$/.test(row.value))continue;
  const own=/^person:tmdb_(?:actor|director)\/(\d+)$/.exec(row.person_id)?.[1],value=String(row.value),kept=numbers.get(row.person_id);
  if(kept===undefined||kept!==own&&(value===own||Number(value)<Number(kept)))numbers.set(row.person_id,value);
 }
 // A Person without a TMDB number has the slug of a record, else the encoded id. The two follow-up reads run together.
 const unnumbered=ids.filter(id=>!numbers.has(id)),records=new Map(unnumbered.map(id=>[id,[]]));
 const wanted=names?ids.filter(id=>numbers.has(id)&&latinOf(originals.get(id)??null,null)===null):[];
 const spelled=new Map(read.map(row=>[row.person_id,row])),unread=wanted.filter(id=>!spelled.has(id));
 const [recorded,later]=await Promise.all([unnumbered.length?many(db,PERSON_RECORDS_SQL,[JSON.stringify(unnumbered)]):[],unread.length?many(db,PERSON_LATIN_SQL,[JSON.stringify(unread)]):[]]);
 for(const row of later)spelled.set(row.person_id,row);
 for(const row of recorded){const own=records.get(row.person_id);if(own.length<50)own.push(row.record_id);}
 for(const id of unnumbered){
  const slug=[id,...records.get(id)].map(record=>SLUG_RECORD.exec(record)?.[1]).find(value=>value&&!/^\d+(-|$)/.test(value));
  found.set(id,{number:null,path:'/person/'+(slug??encodeURIComponent(id))});
 }
 for(const [id,number] of numbers){
  const slug=names?nameSlug(latinOf(originals.get(id)??null,spelled.get(id))):'';
  found.set(id,{number,path:'/person/'+number+(slug?'-'+slug:'')});
 }
}
// Map(personId -> {number, path}). `names` false leaves the name part off (the Person page reads it itself). Throws what the reads throw.
// `read`: the rows of filmPersonPathSpecs when the caller already has them (they may name more Persons than `ids`).
export async function personAddresses(env,ids,{names=true,read}={}){
 const list=[...new Set(ids)].filter(id=>typeof id==='string'&&id.startsWith('person:')),found=new Map();
 if(read){const known=new Set(list),[numbers,latin]=read;if(list.length)await chunkOf(env,list,names,found,numbers.filter(row=>known.has(row.person_id)),latin);return found;}
 for(let at=0;at<list.length;at+=PERSON_PATH_CHUNK)await chunkOf(env,list.slice(at,at+PERSON_PATH_CHUNK),names,found);
 return found;
}
// Map(personId -> path) for a link. A path is a convenience of the answer, never a reason to refuse it: a failed read gives an empty Map and the page builds
// the address from the id (ReturnHome.personPath).
export async function personPaths(env,ids,options){
 try{return new Map([...await personAddresses(env,ids,options)].map(([id,entry])=>[id,entry.path]));}
 catch(error){console.warn(JSON.stringify({event:'person_paths_unavailable',reason:String(error?.cause?.message||error?.message||'unknown').slice(0,200)}));return new Map();}
}
// `lists` are arrays of people that carry a Person id under `key`. Answers the same lists with `path` on copies: the given objects are not changed.
export async function withPersonPaths(env,lists,key='holder',options){
 const ids=lists.flatMap(list=>(list||[]).map(person=>person?.[key])).filter(Boolean);
 if(!ids.length)return lists;
 const paths=await personPaths(env,ids,options);
 return lists.map(list=>list&&list.map(person=>paths.has(person?.[key])?{...person,path:paths.get(person[key])}:person));
}
// The `directors` and `actors` of programme, Watchlist and Finds Films.
export async function addCastPaths(env,films){
 const list=(films||[]).filter(Boolean),lists=list.flatMap(film=>[film.directors,film.actors]);
 const painted=await withPersonPaths(env,lists);
 if(painted!==lists)list.forEach((film,index)=>{if(film.directors)film.directors=painted[index*2];if(film.actors)film.actors=painted[index*2+1];});
}
// The «stuck» people of stored Events get their address at read; the Event itself is not changed in the store.
export async function addStuckPersonPaths(env,events){
 const owners=(events||[]).filter(event=>Array.isArray(event?.stuckItems));
 const lists=owners.map(event=>event.stuckItems.map(item=>item?.kind==='person'?item:null));
 const painted=await withPersonPaths(env,lists,'id');
 if(painted!==lists)owners.forEach((event,index)=>{event.stuckItems=event.stuckItems.map((item,at)=>painted[index][at]??item);});
}
