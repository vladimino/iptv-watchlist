// AIR-1023 / ADR 0273 (slice S1). The Admin live read of the owning D1 facts: population and per-record facts, by bounded reads. NOT CONNECTED: build.mjs does not bundle this module and no route calls it;
// slices S2, S3, S5 and S8 wire it. SELECTs only: no write, no R2, no provider call, no snapshot, pin or read model.
// Admin states no rule of its own here. Titles come from the shared display title resolver (ADR 0243), Person names from the shared name policy, key holders from the canonical Person key rule, Film claims
// from the admission writer's claim rule, and the queue predicates stay in src/domain/admin-query.js: the records below have the shape that library reads.
// What could not be read is typed, never zero: the field is left off the record and the queue code is named in `unavailable` with the reason. A held or moved authority throws (the caller answers 503).
import {CREDIT_HOLDERS_SQL,PERSON_NAME_FACTS_SQL,PERSON_ORIGINAL_SQL,database,failed,many,readAuthority,readServedMarker,readSource} from './film-person-authority.js';
import {typedClaimVerdict} from './canonical-catalog-reader.js';
import {displayTitles} from './canonical-read-model.js';
import {parseTypedFilmId} from './film-aggregate-resolver.js';
import {externalIdProjectionBatch} from './canonical-person-key.js';
import {openPersonGate} from './canonical-person-reader.js';
import {canonicalCreditName} from './domain/canonical-person-read-model.js';
import {declaredLanguage} from './localization-resolution.js';
import {currentGeneration,readMembers} from './published-epg.js';

export const ADMIN_LIVE_BATCH=500;
const TITLE_BATCH=200;
const CLAIM_SCHEME={tmdb_movie:'tmdb',tmdb_tv:'tmdb_tv',letterboxd_lid:'letterboxd'};
const FATAL=['film_person_held','film_person_unavailable','film_person_generation_moved'];
const LOCALIZATION_QUEUES=['localization-missing','localization-provisional','localization-conflict'];

const json=list=>JSON.stringify(list);
const byText=(a,b)=>(a<b?-1:a>b?1:0);
const flag=value=>Number(value)===1;
const groupBy=(rows,key)=>{const out=new Map();for(const row of rows){if(!out.has(row[key]))out.set(row[key],[]);out.get(row[key]).push(row);}return out;};
function bounded(limit){if(!Number.isInteger(limit)||limit<1||limit>ADMIN_LIVE_BATCH)throw failed('admin_live_invalid');return limit;}
function idList(values){
 if(!Array.isArray(values)||values.length>ADMIN_LIVE_BATCH||values.some(value=>typeof value!=='string'||!value))throw failed('admin_live_invalid');
 return [...new Set(values)];
}
async function read(db,sql,params){
 try{return await many(db,sql,params);}
 catch(error){throw failed('canonical_read_unavailable',error);}
}
async function filmGate(env){
 const gate=await readAuthority(env);
 if(readSource(gate)!=='d1')throw failed('canonical_read_not_authoritative');
 return gate;
}
async function filmStill(env,gate){
 const again=await readServedMarker(env);
 if(again.state!=='open'||again.generation!==gate.generation)throw failed('film_person_generation_moved');
}
async function personGate(env){
 const held=await openPersonGate(env);
 if(held.authority.mode!=='canonical')throw failed('person_authority_legacy');
 return held;
}
async function personStill(held){if(!await held.unmoved())throw failed('film_person_generation_moved');}

// ---- population (ADR 0273 section 2) ----

// The `programme` members of the CURRENT published run, in the order of the stored member key. No pin: a later call reads the run that is current then.
async function programmeKeys(env){
 const live=await currentGeneration(env);
 if(!live?.programmeRunId)throw failed('programme_unavailable');
 const members=await readMembers(env,live.programmeRunId,'programme');
 return {runId:live.programmeRunId,keys:[...new Set(members.map(member=>String(member.filmId)))].sort(byText)};
}
// Member keys -> Film, for reading only (a card or an action resolves identity again with the resolver). A member without exactly one Film stays a typed row with its stored key.
async function mapKeys(db,keys){
 const typed=keys.map(key=>{try{return {key,...parseTypedFilmId(key)};}catch{return {key,scheme:null};}});
 const wanted=typed.filter(item=>CLAIM_SCHEME[item.scheme]).map(item=>[CLAIM_SCHEME[item.scheme],item.value]);
 const direct=typed.filter(item=>item.scheme==='film').map(item=>item.value);
 const claims=[],own=new Set();
 for(let at=0;at<wanted.length;at+=ADMIN_LIVE_BATCH)claims.push(...await read(db,"SELECT c.scheme AS scheme,c.value AS value,c.film_id AS film_id,c.trusted AS trusted,c.conflicting AS conflicting,EXISTS (SELECT 1 FROM film_redirect r WHERE r.from_id=c.film_id) AS retired FROM json_each(?) j CROSS JOIN film_external_id c ON c.scheme=json_extract(j.value,'$[0]') AND c.value=json_extract(j.value,'$[1]')",[json(wanted.slice(at,at+ADMIN_LIVE_BATCH))]));
 if(direct.length)for(const row of await read(db,'SELECT f.id AS id FROM json_each(?) j CROSS JOIN film f ON f.id=j.value WHERE NOT EXISTS (SELECT 1 FROM film_redirect r WHERE r.from_id=f.id)',[json(direct)]))own.add(row.id);
 const byKey=new Map();
 for(const row of claims){const key=row.scheme+'\u0000'+row.value;if(!byKey.has(key))byKey.set(key,[]);byKey.get(key).push(row);}
 return typed.map(item=>{
  const unmapped=reason=>({key:item.key,filmId:null,mapping:reason});
  if(item.scheme===null)return unmapped('invalid_key');
  if(item.scheme==='film')return own.has(item.value)?{key:item.key,filmId:item.value,mapping:'mapped'}:unmapped('no_film');
  const rows=byKey.get(CLAIM_SCHEME[item.scheme]+'\u0000'+item.value)||[];
  const verdict=typedClaimVerdict(rows);
  if(verdict.state==='conflict')return unmapped('claim_conflict');
  if(verdict.state==='absent')return unmapped('no_film');
  if(rows.some(row=>flag(row.retired)))return unmapped('retired');
  return {key:item.key,filmId:verdict.owner,mapping:'mapped'};
 });
}
const page=(rows,limit,keyOf)=>({items:rows.slice(0,limit),next:rows.length>limit?keyOf(rows[limit-1]):null});

// One keyset page of a population: {kind, population, runId, readAt, items, next}. `after` is the last `key` served, `next` is null only at exhaustion.
// Film items {key, filmId, mapping}: the key is the stored member key (programme) or film.id (all). Person items {key, personId}.
export async function readAdminLivePopulation(env,{kind,population='programme',after=null,limit=ADMIN_LIVE_BATCH,readAt=new Date().toISOString()}={}){
 if((kind!=='film'&&kind!=='person')||(population!=='programme'&&population!=='all')||(after!==null&&typeof after!=='string'))throw failed('admin_live_invalid');
 bounded(limit);
 const db=database(env),from=after??'',head={kind,population,runId:null,readAt};
 if(kind==='film'){
  const gate=await filmGate(env);
  let result;
  if(population==='all'){
   const rows=await read(db,'SELECT f.id AS id FROM film f WHERE f.id>? AND NOT EXISTS (SELECT 1 FROM film_redirect r WHERE r.from_id=f.id) ORDER BY f.id LIMIT ?',[from,limit+1]);
   result=page(rows.map(row=>({key:row.id,filmId:row.id,mapping:'mapped'})),limit,item=>item.key);
  }else{
   const {runId,keys}=await programmeKeys(env);
   head.runId=runId;
   const found=page(keys.filter(key=>byText(key,from)>0).slice(0,limit+1),limit,key=>key);
   result={items:await mapKeys(db,found.items),next:found.next};
  }
  await filmStill(env,gate);
  return {...head,...result};
 }
 const held=await personGate(env),gate=await filmGate(env);
 let rows;
 if(population==='all'){
  rows=await read(db,'SELECT p.id AS person_id FROM person p WHERE p.id>? AND EXISTS (SELECT 1 FROM person_record r WHERE r.person_id=p.id) ORDER BY p.id LIMIT ?',[from,limit+1]);
 }else{
  const {runId,keys}=await programmeKeys(env);
  head.runId=runId;
  const films=[...new Set((await mapKeys(db,keys)).map(item=>item.filmId).filter(Boolean))];
  rows=await read(db,CREDIT_HOLDERS_SQL,[json(films),from,limit+1]);
 }
 await filmStill(env,gate);
 await personStill(held);
 return {...head,...page(rows.map(row=>({key:row.person_id,personId:row.person_id})),limit,item=>item.key)};
}

// ---- Film facts (sections 3 and 4) ----

async function titlesOf(env,ids,gate){
 const titles=new Map();
 for(let at=0;at<ids.length;at+=TITLE_BATCH)for(const [id,title] of (await displayTitles(env,ids.slice(at,at+TITLE_BATCH),gate)).titles)titles.set(id,title);
 return titles;
}
const LOCALIZATION_STATUS={owner:'reviewed',reviewed:'reviewed',automatic:'provisional',none:'missing',owner_conflict:'conflict'};
function titleFields(title,stored){
 const conflicts=[
  ...(title.ownerConflict||[]).map(item=>({value:item.value,source:'owner',reason:'owner_conflict'})),
  ...title.held.map(item=>({value:item.value,source:item.source,reason:item.reason})),
  ...stored.map(row=>({value:row.value,source:row.source,reason:row.reason})),
 ];
 return {
  title:{state:title.tier==='owner_conflict'?'conflict':title.value===null?'absent':'value',value:title.value,tier:title.tier,source:title.source},
  localization:{status:LOCALIZATION_STATUS[title.tier],value:title.value},
  localizationConflicts:conflicts,
 };
}
// The facts of up to ADMIN_LIVE_BATCH population items. `members` are Film items of readAdminLivePopulation, or {key, filmId} pairs. -> {items, unavailable, readAt}
// An unmapped member carries identity `unresolved` and nothing else: it was not evaluated for any other predicate. A Film id with no row is {state:'not_found'}; a retired one {state:'redirected'}.
export async function readAdminLiveFilms(env,members,{readAt=new Date().toISOString()}={}){
 if(!Array.isArray(members)||members.length>ADMIN_LIVE_BATCH||members.some(item=>typeof item?.key!=='string'||(item.filmId!==null&&typeof item.filmId!=='string')))throw failed('admin_live_invalid');
 const gate=await filmGate(env),db=database(env),unavailable={};
 const requested=[...new Set(members.map(item=>item.filmId).filter(Boolean))],bound=[json(requested)];
 const redirects=new Map((await read(db,'SELECT r.from_id AS from_id,r.to_film_id AS to_film_id FROM json_each(?) j CROSS JOIN film_redirect r ON r.from_id=j.value',bound)).map(row=>[row.from_id,row.to_film_id]));
 const films=new Map((await read(db,'SELECT f.id AS id,f.original_title AS original_title,m.film_id IS NOT NULL AS has_metadata,m.year AS year FROM json_each(?) j CROSS JOIN film f ON f.id=j.value LEFT JOIN film_metadata m ON m.film_id=f.id',bound)).map(row=>[row.id,row]));
 const ids=requested.filter(id=>films.has(id)&&!redirects.has(id)),live=[json(ids)];
 const claims=groupBy(await read(db,'SELECT c.film_id AS film_id,c.scheme AS scheme,c.value AS value,c.trusted AS trusted,c.conflicting AS conflicting FROM json_each(?) j CROSS JOIN film_external_id c ON c.film_id=j.value ORDER BY c.film_id,c.scheme,c.value',live),'film_id');
 const aliases=groupBy(await read(db,'SELECT a.film_id AS film_id,a.value AS value FROM json_each(?) j CROSS JOIN film_alias a ON a.film_id=j.value ORDER BY a.film_id,a.kind,a.value',live),'film_id');
 let states=null,stored=new Map(),titles=null;
 try{states=groupBy(await read(db,'SELECT s.film_id AS film_id,s.part AS part,s.status AS status FROM json_each(?) j CROSS JOIN catalog_enrichment_state s ON s.film_id=j.value',live),'film_id');}
 catch(error){unavailable['metadata-failed']=error.code;}
 try{
  stored=groupBy(await read(db,"SELECT c.entity_id AS film_id,c.value AS value,c.source AS source,c.reason AS reason FROM localization_conflict c WHERE c.entity_kind='film' AND c.entity_id IN (SELECT value FROM json_each(?)) ORDER BY c.entity_id,c.id",live),'film_id');
  titles=await titlesOf(env,ids,gate);
 }catch(error){
  if(FATAL.includes(error?.code))throw error;
  for(const code of LOCALIZATION_QUEUES)unavailable[code]=error?.code||'canonical_read_unavailable';
 }
 await filmStill(env,gate);
 const items=members.map(({key,filmId,mapping})=>{
  if(filmId===null)return {id:'member:'+key,storedId:key,filmId:null,mapping:mapping||'no_film',identity:{status:'unresolved'},preferred:null,externalIds:[],aliases:[]};
  if(redirects.has(filmId))return {id:filmId,storedId:key,filmId,state:'redirected',to:redirects.get(filmId)};
  const row=films.get(filmId);
  if(!row)return {id:filmId,storedId:key,filmId,state:'not_found'};
  const externalIds=(claims.get(filmId)||[]).map(item=>({scheme:item.scheme,value:String(item.value),trusted:flag(item.trusted),conflicting:flag(item.conflicting)}));
  const proven=scheme=>externalIds.some(item=>item.scheme===scheme&&item.trusted&&!item.conflicting);
  const state=states?.get(filmId)||[];
  const named=titles?titleFields(titles.get(filmId),stored.get(filmId)||[]):{title:{state:'unavailable',value:null}};
  return {
   id:filmId,storedId:key,filmId,mapping:'mapped',
   originalTitle:row.original_title??null,preferred:named.title.value??row.original_title??null,year:row.year??null,
   externalIds,aliases:(aliases.get(filmId)||[]).map(item=>({value:item.value})),
   identity:{status:proven('letterboxd')&&proven('tmdb')?'resolved':'unresolved'},
   metadata:{status:flag(row.has_metadata)?'present':'missing',failed:states?state.some(item=>(item.part==='core'||item.part==='credits')&&item.status==='needs_attention'):null,enrichmentState:states?state.length>0:null},
   ...named,
  };
 });
 return {items,unavailable,readAt};
}

// ---- Person facts (section 7) ----

// The batched name-fact reader: ONE statement per kind per call of up to ADMIN_LIVE_BATCH ids, whatever the Person total.
//   records and external keys; the holders of those keys; names with their sources and originals; redirects. Name aliases are one more statement, only when a search asks for them.
// -> Map(personId -> {state:'found', name, externalIds, aliases} | {state:'redirected', to} | {state:'not_found'}), plus `unavailable`.
export async function readAdminLiveNameFacts(env,ids,{aliases=false}={}){
 const list=idList(ids),held=await personGate(env),gate=await filmGate(env),db=database(env),bound=[json(list)],unavailable={};
 const redirects=new Map((await read(db,'SELECT r.from_id AS from_id,r.to_person_id AS to_person_id FROM json_each(?) j CROSS JOIN person_redirect r ON r.from_id=j.value',bound)).map(row=>[row.from_id,row.to_person_id]));
 const records=groupBy(await read(db,'SELECT r.person_id AS person_id,r.record_id AS record_id,e.scheme AS scheme,e.value AS value,e.trusted AS trusted,e.conflicting AS conflicting,e.source AS source,e.obtained AS obtained,e.observed_at AS observed_at FROM json_each(?) j CROSS JOIN person_record r ON r.person_id=j.value LEFT JOIN person_record_external_id e ON e.record_id=r.record_id ORDER BY r.person_id,r.record_id,e.scheme,e.value',bound),'person_id');
 const found=list.filter(id=>records.has(id)),live=[json(found)];
 let keys=null,names=null,named=new Map();
 try{keys=await externalIdProjectionBatch(db,found.map(personId=>({personId,recordIds:[...new Set(records.get(personId).map(row=>row.record_id))],assertions:records.get(personId).filter(row=>row.scheme!==null)})));}
 catch(error){unavailable['external-id-conflict']=error?.code||'canonical_read_unavailable';}
 try{
  const rows=await read(db,'SELECT k.value AS person_id,'+PERSON_NAME_FACTS_SQL('k.value')+' AS name_facts,'+PERSON_ORIGINAL_SQL('k.value')+' AS original FROM json_each(?) k',live);
  names=new Map(rows.map(row=>[row.person_id,canonicalCreditName(row,declaredLanguage)]));
  if(aliases)named=groupBy(await read(db,"SELECT r.person_id AS person_id,a.value AS value FROM json_each(?) j CROSS JOIN person_record r ON r.person_id=j.value INNER JOIN person_record_alias a ON a.record_id=r.record_id WHERE a.kind='name' ORDER BY r.person_id,a.record_id,a.value",live),'person_id');
 }catch(error){
  for(const code of LOCALIZATION_QUEUES)unavailable[code]=error?.code||'canonical_read_unavailable';
  names=null;
 }
 await filmStill(env,gate);
 await personStill(held);
 const items=new Map(list.map(id=>{
  if(redirects.has(id))return [id,{state:'redirected',to:redirects.get(id)}];
  if(!records.has(id))return [id,{state:'not_found'}];
  return [id,{state:'found',name:names?names.get(id):null,externalIds:keys?keys.get(id):null,aliases:aliases&&names?(named.get(id)||[]).map(row=>row.value):null}];
 }));
 return {items,unavailable};
}

const NAME_STATUS={owner:'reviewed',external:'reviewed',historical:'reviewed',provisional:'provisional',missing:'missing'};
// The Person records of the queue library over the facts above. -> {items, unavailable, readAt}
export async function readAdminLivePeople(env,ids,{aliases=false,readAt=new Date().toISOString()}={}){
 const facts=await readAdminLiveNameFacts(env,ids,{aliases});
 const items=[...facts.items].map(([personId,person])=>{
  const base={id:personId,personId};
  if(person.state!=='found')return {...base,...person};
  const {name,externalIds}=person;
  return {
   ...base,
   ...(name?{preferred:name.name,original:name.original,localization:{status:NAME_STATUS[name.status],value:name.accepted},localizationConflicts:name.conflicts,name:{state:name.accepted===null?'absent':'value',value:name.accepted,tier:name.status}}:{name:{state:'unavailable',value:null}}),
   aliases:(person.aliases||[]).map(value=>({value})),
   // The key-conflict rule of the canonical Person card: a rejected assertion, or a key held by another or by several People.
   externalIds:externalIds?externalIds.map(item=>({scheme:item.scheme,value:item.value,holder:item.holder,conflicting:item.holder==='other'||item.holder==='ambiguous'||item.assertions.some(entry=>entry.conflicting)})):[],
   identity:{status:'resolved'},
  };
 });
 return {items,unavailable:facts.unavailable,readAt};
}
