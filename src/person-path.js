// AIR-1317: the address `/person/<tmdb number>-<latin name>` for a SET of Persons, so that every link of the site is the canonical one from the start.
// One person's address (src/person-page-route.js) is read by this same code. Every Person list is one JSON bind: at most three statements per PERSON_PATH_CHUNK ids,
// never one per Person. Reads only; nothing is stored (docs/reference/api/catalog.md, «Person page addresses»).
import {database,many,PERSON_ORIGINAL_SQL,PERSON_NAME_RULES_VERSION,personNameTablePresent} from './film-person-authority.js';
import {nativeIdSql} from './canonical-person-key.js';
import {originalName,foldName} from './domain/canonical-person-read-model.js';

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
// The holder is `holderSql` shaped for rows read: the two native record ids are joined by primary key, and the trusted evidence of a number is asked only when no record carries it
// (tests/person-page-route.mjs compares the two rules).
const HOLDER="(CASE WHEN na.person_id IS NULL AND nd.person_id IS NULL THEN (SELECT CASE WHEN COUNT(DISTINCT e.person_id)=1 THEN MIN(e.person_id) END FROM person_record_external_id e WHERE e.scheme=k.scheme AND e.value=k.value AND e.trusted=1 AND e.conflicting=0) WHEN na.person_id IS NULL THEN nd.person_id WHEN nd.person_id IS NULL OR nd.person_id=na.person_id THEN na.person_id END)";
const numbersSql=(ids,stored=false)=>'SELECT k.person_id AS person_id,k.value AS value,'+HOLDER+' AS holder,'+(stored?'CASE WHEN n.person_id IS NULL THEN '+PERSON_ORIGINAL_SQL('k.person_id')+' ELSE json_array(n.original_name) END':PERSON_ORIGINAL_SQL('k.person_id'))+' AS original FROM ('
 +"SELECT i.id AS person_id,'tmdb_person' AS scheme,e.value AS value FROM "+ids+" i CROSS JOIN person_record r ON r.person_id=i.id CROSS JOIN person_record_external_id e ON e.record_id=r.record_id WHERE e.scheme='tmdb_person' AND e.trusted=1 AND e.conflicting=0"
 +" UNION SELECT i.id,'tmdb_person',substr(r.record_id,instr(r.record_id,'/')+1) FROM "+ids+" i CROSS JOIN person_record r ON r.person_id=i.id WHERE r.record_id GLOB 'person:tmdb_actor/*' OR r.record_id GLOB 'person:tmdb_director/*') k LEFT JOIN person_record na ON na.record_id="+nativeIdSql('k','actor')+' LEFT JOIN person_record nd ON nd.record_id='+nativeIdSql('k','director')
 +(stored?' LEFT JOIN person_display_name n ON n.person_id=k.person_id AND n.rules_version='+PERSON_NAME_RULES_VERSION:'');
export const PERSON_NUMBERS_SQL=numbersSql(IDS);
// ADR 0334: a current `person_display_name` row already holds the original name (the only part of `original` this reader uses), so no alias is read for that Person.
// Without a current row the original is derived from the aliases, as before. A single Person keeps the live derivation (ADR 0334 decision 6) and asks no schema probe.
export const PERSON_STORED_NUMBERS_SQL=numbersSql(IDS,true);
export const PERSON_RECORDS_SQL='SELECT r.person_id AS person_id,r.record_id AS record_id FROM json_each(?) j CROSS JOIN person_record r ON r.person_id=j.value ORDER BY r.person_id,r.record_id';
// Only for an original name that is not Latin: what the Person page picks its Latin name from, cut to the values that can decide it. A display name of another script cannot be
// the answer nor, having another key, hide one, so only values with a Latin letter are sent (a superset of latinText: JS decides). Provenance is left out: only an owner's
// reviewed fact makes a Latin value a name. The 400 cap of the Person page applies before the filter.
// D1 refuses a LIKE or GLOB pattern over 50 bytes (error 7500, migrations/0021), which the local SQLite does not: the class is split.
const HAS_LATIN=column=>'('+['A-Za-zªºÀ-ʸ','ᴀ-ᵿḀ-ỿⁱⁿₐ-ₜ','KÅℲⅎⅠ-ↈⱠ-Ɀ','Ꜣ-ꟿﬀ-ﬆＡ-Ｚａ-ｚ'].map(letters=>column+" GLOB '*["+letters+"]*'").join(' OR ')+')';
const latinSql=people=>'SELECT j.value AS person_id,(SELECT json_group_array(json_array(f.record_id,f.source,f.value,f.owner)) FROM (SELECT d.person_id AS record_id,d.source AS source,d.value AS value,(d.status=\'reviewed\' AND d.authority=\'owner\') AS owner FROM person_record m INNER JOIN person_dimension d ON d.person_id=m.record_id AND d.dimension=\'localization\' WHERE m.person_id=j.value UNION ALL SELECT s.person_id,s.source,s.value,0 FROM person_record m INNER JOIN person_localization_source s ON s.person_id=m.record_id WHERE m.person_id=j.value) f WHERE '+HAS_LATIN('f.value')+') AS facts,(SELECT json_group_array(json_array(t.record_id,t.kind,t.value,t.source,t.type)) FROM (SELECT a.record_id,a.kind,a.value,a.source,a.type FROM person_record m INNER JOIN person_record_alias a ON a.record_id=m.record_id WHERE m.person_id=j.value ORDER BY a.record_id,a.kind,a.value,a.source LIMIT 400) t WHERE '+HAS_LATIN('t.value')+') AS aliases FROM '+people;
export const PERSON_LATIN_SQL=latinSql('json_each(?) j');
// Both reads keyed by a Film (its directors and actors), so the Film page sends them in its one batch. The second takes the Persons with no name in a record or with a
// Cyrillic original; any other one it misses is read after the batch.
const FILM_PEOPLE="(SELECT DISTINCT m.person_id AS value FROM film_person_credit_record c CROSS JOIN person_record m ON m.record_id=c.record_id WHERE c.film_id=? AND c.role IN ('director','actor'))";
export const filmPersonPathSpecs=filmId=>[
 [numbersSql(FILM_PEOPLE.replace('AS value','AS id')),[filmId,filmId],'many'],
 [latinSql(FILM_PEOPLE+" j WHERE COALESCE(json_extract("+PERSON_ORIGINAL_SQL('j.value')+",'$[0]'),'') NOT GLOB '*[A-Za-z]*'"),[filmId],'many'],
];

// latinNameOf(spelled, projectAliases(...)) in one pass: the projection keeps one item per folded value (an accepted one, then by record, source, value) and lists them by
// that key, so only those two orders are needed here. The full projection (journal times, marks) costs several times as much for a large answer.
const byText=(a,b)=>a<b?-1:a>b?1:0;
const precedes=(a,b)=>(b.accepted-a.accepted||byText(a.recordId||'',b.recordId||'')||byText(a.source||'',b.source||'')||byText(a.value,b.value))<0;
function latinOf(original,row){
 const first=original===null?null:JSON.parse(original),spelled=first?originalName([{kind:'name',value:first[0],type:first[1],recordId:first[2]}]):null;
 if(latinText(spelled))return spelled;
 if(!row)return null;
 const kept=new Map();
 const take=item=>{const key=foldName(item.value),held=kept.get(key);if(key&&(!held||precedes(item,held)))kept.set(key,item);};
 for(const [recordId,kind,value,source,type] of JSON.parse(row.aliases))take({recordId,kind,value,source,type,accepted:false});
 // A Latin value of a fact is a name only as the owner's reviewed one; any other is unverified evidence, which may still stand for its key.
 for(const [recordId,source,value,owner] of JSON.parse(row.facts))if(value.trim())take({recordId,kind:'name',value,source,type:owner?'owner':'unverified',accepted:Boolean(owner)});
 let name=null,aka=null;
 for(const [key,item] of kept){
  if(item.type==='unverified'||item.kind!=='name'||!latinText(item.value))continue;
  if(item.type==='aka'){if(!aka||key<aka.key)aka={key,value:item.value};}else if(!name||key<name.key)name={key,value:item.value};
 }
 return (name||aka)?.value??null;
}

async function chunkOf(env,ids,names,found,prefetched,read=[]){
 const db=database(env),list=JSON.stringify(ids),numbers=new Map(),originals=new Map();
 for(const row of prefetched??await many(db,ids.length>1&&await personNameTablePresent(db)?PERSON_STORED_NUMBERS_SQL:PERSON_NUMBERS_SQL,[list,list])){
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
