// AIR-1023 / ADR 0273. The Admin live read of the owning D1 facts: population and per-record facts, by bounded reads. build.mjs bundles it as `AdminLiveReader`; the Film queues (slice S2) and the
// title review record (slice S5, AIR-1027: `readAdminLiveReview`) of src/admin/read.js call it, the Person queues and the archive preview follow in their slices. SELECTs only: no write, no R2, no provider call, no snapshot, pin or read model.
// Admin states no rule of its own here. Titles come from the shared display title resolver (ADR 0243), Person names from the shared name policy, key holders from the canonical Person key rule, Film claims
// from the admission writer's claim rule, and the queue predicates stay in src/domain/admin-query.js: the records below have the shape that library reads.
// The owner-review overlay is today's own: `adminPersonSubject` / `adminApplyOwnerFilm` (src/admin/read.js) over `personView` (src/domain/film-person.js) and the shared `reconcilePersonName`. Those sources are
// plain scripts of the Worker scope, not modules: the bundle provides the names, and an offline caller loads them first (scripts/admin-live-domain.mjs). A missing one is a ReferenceError, never a skipped rule.
// What could not be read is typed, never zero: the field is left off the record and the queue code is named in `unavailable` with the reason. A held or moved authority throws (the caller answers 503).
import {readFilmPeople,readNamesakes,readSameFilmFacts} from './person-same-film-facts.js';
import {judgeSameFilmName} from './domain/canonical-person-membership.js';
import {notRemoved,removalAware} from './film-removal-sql.js';
import {PROGRAMME_CAST_HEAD_SQL,PROGRAMME_CAST_SQL,PROGRAMME_ORDINAL_BOUND,PROGRAMME_ACTOR_LIMIT,programmeHolders,PERSON_NAME_FACTS_SQL,PERSON_ORIGINAL_SQL,personNameTablePresent,readPersonNameRows,database,failed,many,readAuthority,readServedMarker,readSource} from './film-person-authority.js';
import {typedClaimVerdict} from './canonical-catalog-reader.js';
import {displayTitles} from './canonical-read-model.js';
import {parseTypedFilmId} from './film-aggregate-resolver.js';
import {externalIdProjectionBatch,nativeKeyOf} from './canonical-person-key.js';
import {PersonSearchIndex,readyVerdict,READY_SQL,NO_SUCH_SCHEMA} from './person-search-index-access.js';
import {openPersonGate} from './canonical-person-reader.js';
import {canonicalCreditName,dictionaryNameStatus} from './domain/canonical-person-read-model.js';
import {declaredLanguage} from './localization-resolution.js';
import {currentGeneration,readMembers} from './published-epg.js';
import {loadSnapshotReviews,ownerText} from './owner-review-d1.js';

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
 for(let at=0;at<wanted.length;at+=ADMIN_LIVE_BATCH)claims.push(...await removalAware(sql=>read(db,sql("SELECT c.scheme AS scheme,c.value AS value,c.film_id AS film_id,c.trusted AS trusted,c.conflicting AS conflicting,EXISTS (SELECT 1 FROM film_redirect r WHERE r.from_id=c.film_id) AS retired,"+notRemoved('c.film_id')+" AS live FROM json_each(?) j CROSS JOIN film_external_id c ON c.scheme=json_extract(j.value,'$[0]') AND c.value=json_extract(j.value,'$[1]')",),[json(wanted.slice(at,at+ADMIN_LIVE_BATCH))])));
 const hidden=new Set();
 if(direct.length)for(const row of await removalAware(sql=>read(db,sql('SELECT f.id AS id,'+notRemoved('f.id')+' AS live FROM json_each(?) j CROSS JOIN film f ON f.id=j.value WHERE NOT EXISTS (SELECT 1 FROM film_redirect r WHERE r.from_id=f.id)'),[json(direct)])))(Number(row.live)===0?hidden:own).add(row.id);
 const byKey=new Map();
 for(const row of claims){const key=row.scheme+'\u0000'+row.value;if(!byKey.has(key))byKey.set(key,[]);byKey.get(key).push(row);}
 return typed.map(item=>{
  const unmapped=reason=>({key:item.key,filmId:null,mapping:reason});
  if(item.scheme===null)return unmapped('invalid_key');
  if(item.scheme==='film'&&hidden.has(item.value))return unmapped('removed');
  if(item.scheme==='film')return own.has(item.value)?{key:item.key,filmId:item.value,mapping:'mapped'}:unmapped('no_film');
  const rows=byKey.get(CLAIM_SCHEME[item.scheme]+'\u0000'+item.value)||[];
  const verdict=typedClaimVerdict(rows);
  if(verdict.state==='conflict')return unmapped('claim_conflict');
  if(verdict.state==='absent')return unmapped('no_film');
  if(rows.some(row=>flag(row.retired)))return unmapped('retired');
  if(rows.some(row=>row.film_id===verdict.owner&&Number(row.live)===0))return unmapped('removed');
  return {key:item.key,filmId:verdict.owner,mapping:'mapped'};
 });
}
// ADR 0311: a programme member of a removed Film is in no Admin list, count or stopped row.
const shown=items=>items.filter(item=>item.mapping!=='removed');
const page=(rows,limit,keyOf)=>({items:rows.slice(0,limit),next:rows.length>limit?keyOf(rows[limit-1]):null});

// ---- the one input of the queues that is not a canonical fact (read once, under the caller's gate) ----

// The owner-review document through its own reader. Unreadable or not D1-authoritative: the localization queues are unavailable, because today's meaning includes it.
async function reviewsOf(env){
 try{
  const answer=await loadSnapshotReviews(env);
  if(!answer)return {reason:'owner_review_unavailable'};
  return {films:answer.body?.films||{},people:answer.body?.people||{}};
 }catch(error){return {reason:error?.code||'owner_review_unavailable'};}
}
// The published programme document is never read here (owner decision of 2026-12-25, ADR 0273 amendment 9): membership of the run is all Admin takes from the publication.
const text=value=>(typeof value==='string'&&value?value:null);
const conflictItems=(list,origin)=>(Array.isArray(list)?list:[]).filter(item=>item&&typeof item==='object').map(item=>({value:item.value??null,source:item.source??null,reason:item.reason??null,origin}));
function mergeConflicts(...lists){
 const out=new Map();
 for(const item of lists.flat()){const key=JSON.stringify([item.value,item.source,item.reason]);if(!out.has(key))out.set(key,item);}
 return [...out.values()];
}
const aliasItems=values=>[...new Set(values.filter(Boolean))].map(value=>({value}));

// ---- population (ADR 0273 section 2) ----

async function filmPage(env,db,population,from,limit){
 if(population==='all'){
  // ADR 0311: the whole-catalogue lists and counts leave removed Films out; «Убранные» is where they are listed.
  const rows=await removalAware(sql=>read(db,sql('SELECT f.id AS id FROM film f WHERE f.id>? AND NOT EXISTS (SELECT 1 FROM film_redirect r WHERE r.from_id=f.id) AND '+notRemoved('f.id')+' ORDER BY f.id LIMIT ?'),[from,limit+1]));
  return {runId:null,...page(rows.map(row=>({key:row.id,filmId:row.id,mapping:'mapped'})),limit,item=>item.key)};
 }
 const {runId,keys}=await programmeKeys(env);
 const found=page(keys.filter(key=>byText(key,from)>0).slice(0,limit+1),limit,key=>key);
 return {runId,items:shown(await mapKeys(db,found.items)),next:found.next};
}
const mappedFilms=members=>[...new Set(members.map(item=>item.filmId).filter(Boolean))];
// The programme People of these Films by two bounded statements (AIR-1025): the head of each cast, then the whole cast of the Films the head did not fill.
async function holdersOf(db,films){
 const head=await read(db,PROGRAMME_CAST_HEAD_SQL,[json(films),json(films),PROGRAMME_ORDINAL_BOUND]);
 const actors=new Map(films.map(id=>[id,new Set()]));
 for(const row of head)if(row.role==='actor')actors.get(row.film_id).add(row.person_id);
 const short=[...actors].filter(([,found])=>found.size<PROGRAMME_ACTOR_LIMIT).map(([id])=>id);
 if(!short.length)return programmeHolders(head);
 const whole=new Set(short);
 return programmeHolders(head.filter(row=>row.role!=='actor'||!whole.has(row.film_id)).concat(await read(db,PROGRAMME_CAST_SQL,[json(short)])));
}
const personItem=row=>({key:row.person_id,personId:row.person_id});
const ALL_PEOPLE_SQL='SELECT p.id AS person_id FROM person p WHERE p.id>? AND EXISTS (SELECT 1 FROM person_record r WHERE r.person_id=p.id) ORDER BY p.id LIMIT ?';
// One keyset page of a population: {kind, population, runId, readAt, items, next}. `after` is the last `key` served, `next` is null only at exhaustion.
// Film items {key, filmId, mapping}: the key is the stored member key (programme) or film.id (all). Person items {key, personId}.
export async function readAdminLivePopulation(env,{kind,population='programme',after=null,limit=ADMIN_LIVE_BATCH,readAt=new Date().toISOString()}={}){
 if((kind!=='film'&&kind!=='person')||(population!=='programme'&&population!=='all')||(after!==null&&typeof after!=='string'))throw failed('admin_live_invalid');
 bounded(limit);
 const db=database(env),from=after??'',head={kind,population,runId:null,readAt};
 if(kind==='film'){
  const gate=await filmGate(env),result=await filmPage(env,db,population,from,limit);
  await filmStill(env,gate);
  return {...head,...result};
 }
 const held=await personGate(env),gate=await filmGate(env);
 let rows;
 if(population==='all'){
  rows=await read(db,ALL_PEOPLE_SQL,[from,limit+1]);
 }else{
  const {runId,keys}=await programmeKeys(env);
  head.runId=runId;
  const holders=await holdersOf(db,mappedFilms(await mapKeys(db,keys)));
  rows=holders.filter(id=>byText(id,from)>0).slice(0,limit+1).map(person_id=>({person_id}));
 }
 await filmStill(env,gate);
 await personStill(held);
 return {...head,...page(rows.map(personItem),limit,item=>item.key)};
}

// ---- «Нет названия по-русски» over all catalogue (ADR 0296 amendment) ----

// The candidates: every live Film that has no stored value the title resolver could take (no automatic source row; no reviewed or provisional localization value, an owner projection aside). A superset of the
// queue, not the rule: the caller's predicate judges each served candidate by the facts of `filmRecords`. No numbered migration: each check is a primary-key lookup of one Film.
// Owner rule (30 Dec 2026): a Film produced in Russia or the USSR, or with no recorded country, whose original title is Russian Cyrillic has its Russian title already, so it is not missing one. Read-time only, nothing is stored.
const RU_MADE="(EXISTS (SELECT 1 FROM film_production_country c WHERE c.film_id=f.id AND c.country_code IN ('RU','SU')) OR NOT EXISTS (SELECT 1 FROM film_production_country c WHERE c.film_id=f.id))";
const RUSSIAN_ORIGINAL="(COALESCE(f.original_title,'') GLOB '*[а-яА-ЯёЁ]*' AND f.original_title NOT GLOB '*[іІїЇєЄґҐўЎ]*' AND "+RU_MADE+")";
const russianLetters=value=>/[а-яё]/i.test(value??'')&&!/[іїєґў]/i.test(value);
const UNTITLED_SQL="SELECT f.id AS id,(EXISTS (SELECT 1 FROM watchlist_film w WHERE w.film_id=f.id) OR EXISTS (SELECT 1 FROM personal_fact p WHERE p.film_id=f.id AND p.kind='watched' AND p.value=1)) AS mine,"
 +"COALESCE(f.discovered_at_ms,0) AS found,COALESCE(m.year,0) AS year FROM film f LEFT JOIN film_metadata m ON m.film_id=f.id WHERE NOT EXISTS (SELECT 1 FROM film_redirect r WHERE r.from_id=f.id) "
 +"AND "+notRemoved('f.id')+" "
 +"AND NOT EXISTS (SELECT 1 FROM film_localization_source s WHERE s.film_id=f.id) AND NOT EXISTS (SELECT 1 FROM film_dimension d WHERE d.film_id=f.id AND d.dimension='localization' AND d.value IS NOT NULL "
 +"AND ((d.status='reviewed' AND COALESCE(CASE WHEN json_valid(d.provenance_json) THEN json_extract(d.provenance_json,'$.projection') END,'')<>'owner_review') OR (d.status='provisional' AND d.source IS NOT NULL AND d.source NOT IN ('owner','dictionary','reviewed')))) "
 // A title the owner saved lives only in the owner review: such a Film is no candidate. `+o.kind` keeps the lookup on the identity index.
 +"AND NOT EXISTS (SELECT 1 FROM owner_review_entry o WHERE o.identity_link=f.id AND +o.kind='film' AND o.identity_state='verified' AND CASE WHEN json_valid(o.payload_json) THEN json_extract(o.payload_json,'$.localization.status')='reviewed' AND json_extract(o.payload_json,'$.localization.provenance.authority')='owner' AND TRIM(COALESCE(json_extract(o.payload_json,'$.localization.value'),''))<>'' ELSE 0 END)";
// The statement with the Russian-original rule. A schema before migration 0116 has no countries, so the rule holds for no Film there.
const noCountries=error=>/no such table: film_production_country/.test(String(error?.cause?.message??error?.message));
const withoutCountries=async(run,fallback)=>{try{return await run();}catch(error){if(!noCountries(error))throw error;return fallback();}};
// Most useful first: in the published programme, then watched or in the Watchlist, then the rest; inside each the newest in the catalogue, then the newest year.
const untitledOrder=(a,b)=>a[0]-b[0]||b[1]-a[1]||b[2]-a[2]||byText(a[3],b[3]);
function untitledAfter(raw){
 let value=null;
 try{value=JSON.parse(raw);}catch{}
 if(!Array.isArray(value)||value.length!==4||!value.slice(0,3).every(Number.isFinite)||typeof value[3]!=='string')throw failed('admin_live_invalid');
 return value;
}
// One page of candidates after the position `after` (the order is computed here; the whole candidate list is small: 1,360 of 16,190 Films on 2026-12-25). -> {items (Film records), unavailable, next, examined, readAt}
export async function readAdminLiveUntitled(env,{after=null,limit,readAt=new Date().toISOString()}){
 bounded(limit);
 const from=after===null?null:untitledAfter(after);
 const gate=await filmGate(env),db=database(env),reviews=await reviewsOf(env);
 const {keys}=await programmeKeys(env),programme=new Set();
 for(const batch of slices(keys))for(const id of mappedFilms(await mapKeys(db,batch)))programme.add(id);
 const untitled=statement=>removalAware(sql=>read(db,sql(statement),[]));
 const ordered=(await withoutCountries(()=>untitled(UNTITLED_SQL+' AND NOT '+RUSSIAN_ORIGINAL),()=>untitled(UNTITLED_SQL))).map(row=>[programme.has(row.id)?0:flag(row.mine)?1:2,Number(row.found),Number(row.year),row.id]).sort(untitledOrder);
 const rest=from===null?ordered:ordered.filter(item=>untitledOrder(item,from)>0),page=rest.slice(0,limit);
 const answer=await filmRecords(env,gate,page.map(item=>({key:item[3],filmId:item[3],mapping:'mapped'})),reviews);
 await filmStill(env,gate);
 return {...answer,next:rest.length>page.length?JSON.stringify(page[page.length-1]):null,examined:page.length,readAt};
}

// ---- Film facts (sections 3 and 4) ----

async function titlesOf(env,ids,gate){
 const batches=Array.from({length:Math.ceil(ids.length/TITLE_BATCH)},(_,at)=>ids.slice(at*TITLE_BATCH,(at+1)*TITLE_BATCH));
 const answers=await Promise.all(batches.map(batch=>displayTitles(env,batch,gate)));
 return new Map(answers.flatMap(answer=>[...answer.titles]));
}
// The owner decision of 2026-12-23 (ADR 0273 amendment 2): `localization-conflict` keeps today's meaning, a conflict that involves a human decision. A value held from an automatic source and a disagreement between
// automatic sources of one tier are not conflicts of the queue. A stored row counts when the value it was displaced by is the owner's or a reviewed one.
const HUMAN_CONFLICT=item=>item?.authority==='owner'||item?.reason==='owner_kept'||item?.reason==='reviewed_kept';
const LOCALIZATION_STATUS={owner:'reviewed',reviewed:'reviewed',automatic:'provisional',none:'missing',owner_conflict:'conflict'};
function titleFields(title,stored){
 const conflicts=[
  ...(title.ownerConflict||[]).map(item=>({value:item.value,source:'owner',reason:'owner_conflict',origin:'owner_conflict'})),
  ...conflictItems((stored||[]).filter(HUMAN_CONFLICT),'stored'),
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
 const gate=await filmGate(env),reviews=await reviewsOf(env);
 const answer=await filmRecords(env,gate,members,reviews);
 await filmStill(env,gate);
 return {...answer,readAt};
}
// The extra columns of one Film the data health model reads (AIR-1028), asked only by Health: what the metadata row holds, never its age, because D1 keeps no fetch time.
const HEALTH_COLUMNS=",m.people_version AS people_version,COALESCE(m.synopsis,'')<>'' AS has_synopsis,m.genres_json AS genres_json,EXISTS (SELECT 1 FROM film_person_credit_record k WHERE k.film_id=f.id) AS has_credits";
async function filmRecords(env,gate,members,reviews,health=false){
 const db=database(env),unavailable={};
 if(reviews.reason)for(const code of LOCALIZATION_QUEUES)unavailable[code]=reviews.reason;
 const requested=[...new Set(members.map(item=>item.filmId).filter(Boolean))],bound=[json(requested)];
 const redirects=new Map((await read(db,'SELECT r.from_id AS from_id,r.to_film_id AS to_film_id FROM json_each(?) j CROSS JOIN film_redirect r ON r.from_id=j.value',bound)).map(row=>[row.from_id,row.to_film_id]));
 const films=new Map((await read(db,'SELECT f.id AS id,f.original_title AS original_title,m.film_id IS NOT NULL AS has_metadata,m.year AS year'+(health?HEALTH_COLUMNS:'')+' FROM json_each(?) j CROSS JOIN film f ON f.id=j.value LEFT JOIN film_metadata m ON m.film_id=f.id',bound)).map(row=>[row.id,row]));
 const ids=requested.filter(id=>films.has(id)&&!redirects.has(id)),live=[json(ids)];
 const russianMade=new Set((await withoutCountries(()=>read(db,"SELECT f.id AS id FROM json_each(?) j CROSS JOIN film f ON f.id=j.value WHERE "+RU_MADE,live),()=>[])).map(row=>row.id));
 const claims=groupBy(await read(db,'SELECT c.film_id AS film_id,c.scheme AS scheme,c.value AS value,c.trusted AS trusted,c.conflicting AS conflicting FROM json_each(?) j CROSS JOIN film_external_id c ON c.film_id=j.value ORDER BY c.film_id,c.scheme,c.value',live),'film_id');
 const aliases=groupBy(await read(db,'SELECT a.film_id AS film_id,a.value AS value FROM json_each(?) j CROSS JOIN film_alias a ON a.film_id=j.value ORDER BY a.film_id,a.kind,a.value',live),'film_id');
 let states=null,stored=new Map(),titles=null;
 try{states=groupBy(await read(db,'SELECT s.film_id AS film_id,s.part AS part,s.status AS status FROM json_each(?) j CROSS JOIN catalog_enrichment_state s ON s.film_id=j.value WHERE s.part<>\'release\'',live),'film_id');}
 catch(error){unavailable['metadata-failed']=error.code;}
 try{
  stored=groupBy(await read(db,"SELECT c.entity_id AS film_id,c.value AS value,c.source AS source,c.reason AS reason,c.authority AS authority FROM localization_conflict c WHERE c.entity_kind='film' AND c.entity_id IN (SELECT value FROM json_each(?)) ORDER BY c.entity_id,c.id",live),'film_id');
  titles=await titlesOf(env,ids,gate);
 }catch(error){
  if(FATAL.includes(error?.code))throw error;
  for(const code of LOCALIZATION_QUEUES)unavailable[code]=error?.code||'canonical_read_unavailable';
 }
 const items=members.map(({key,filmId,mapping})=>{
  if(filmId===null){
   // No Film to judge: the row keeps only what its stored key says.
   const tmdb=/^tmdb_(\d+)$/.exec(key)?.[1]??null;
   return {id:'member:'+key,storedId:key,filmId:null,mapping:mapping||'no_film',identity:{status:'unresolved'},preferred:null,originalTitle:null,externalIds:[...(key.startsWith('tmdb_')?[]:[{scheme:'letterboxd',value:key}]),...(tmdb?[{scheme:'tmdb',value:tmdb}]:[])],aliases:[]};
  }
  if(redirects.has(filmId))return {id:filmId,storedId:key,filmId,state:'redirected',to:redirects.get(filmId)};
  const row=films.get(filmId);
  if(!row)return {id:filmId,storedId:key,filmId,state:'not_found'};
  const externalIds=(claims.get(filmId)||[]).map(item=>({scheme:item.scheme,value:String(item.value),trusted:flag(item.trusted),conflicting:flag(item.conflicting)}));
  const proven=scheme=>externalIds.some(item=>item.scheme===scheme&&item.trusted&&!item.conflicting);
  const state=states?.get(filmId)||[];
  const named=titles?titleFields(titles.get(filmId),stored.get(filmId)||[]):{title:{state:'unavailable',value:null},localizationConflicts:[]};
  // An owner review is found by the stored key, as today; an all-catalogue record also by the keys its claims spell.
  const reviewKeys=[key,...externalIds.filter(item=>item.trusted&&!item.conflicting).map(item=>item.scheme==='letterboxd'?item.value:item.scheme==='tmdb'?'tmdb_'+item.value:null)];
  const entry=reviews.films?.[reviewKeys.find(item=>item&&reviews.films?.[item])]||null;
  const owner=ownerText(entry);
  // Today's Film overlay: an entry is applied only with an owner title, aliases or title reviews, and then its conflicts REPLACE the list it was given.
  const overlaid=list=>conflictItems(adminApplyOwnerFilm({aliases:[],localizationConflicts:list},entry).localizationConflicts,'review');
  const conflicts=mergeConflicts(named.localizationConflicts,overlaid([]));
  const record={
   id:filmId,storedId:key,filmId,mapping:'mapped',
   originalTitle:row.original_title??null,preferred:owner??named.title.value??null,year:row.year??null,
   externalIds,aliases:aliasItems([...(aliases.get(filmId)||[]).map(item=>item.value),...(Array.isArray(entry?.aliases)?entry.aliases.map(item=>text(item)||text(item?.value)):[])]),
   // A verified TV identity is a TMDB identity too: `tmdb` (movie) or `tmdb_tv`, never compared with each other.
   identity:{status:proven('letterboxd')&&(proven('tmdb')||proven('tmdb_tv'))?'resolved':'unresolved'},
   metadata:{status:flag(row.has_metadata)?'present':'missing',failed:states?state.some(item=>(item.part==='core'||item.part==='credits')&&item.status==='needs_attention'):null,enrichmentState:states?state.length>0:null},
   title:named.title,
  };
  if(titles&&!reviews.reason){record.localization=owner?{status:'reviewed',value:owner}:named.localization.status==='missing'&&russianMade.has(filmId)&&russianLetters(row.original_title)?{status:'original',value:row.original_title}:named.localization;record.localizationConflicts=conflicts;}
  if(health&&flag(row.has_metadata))record.stored={peopleVersion:row.people_version??null,synopsisPresent:flag(row.has_synopsis),creditsPresent:flag(row.has_credits),genres:parsed(row.genres_json)};
  return record;
 });
 return {items,unavailable};
}

// ---- the review subject of one Film (slice S5: ADR 0273 section 6) ----

const CLAIM_KEY={letterboxd:value=>value,tmdb:value=>'tmdb_'+value,tmdb_tv:value=>'tmdb_tv:'+value};
const TITLE_ALIAS_KINDS=['title','merged_title','merged_owner_candidate','owner_title'];
const MEMBERS_SQL="SELECT m.film_id AS key FROM json_each(?) j CROSS JOIN published_epg_member m ON m.programme_run_id=? AND m.kind='programme' AND m.film_id=j.value";
// The review subject of one admitted Film (AIR-1122: in the published programme or not), asked by `filmId` (the card) or by the stored key (the title review command). Point reads only:
// no programme document, no credits, no whole membership. -> {state:'member', key, filmId, facts, aliases} | {state:'not_member'} (no Film, or no stored key spells it) | {state:'ambiguous', ownerEntries} (several owner
// entries, or several members and no owner entry: no subject is chosen). A fact domain that could not be read throws: a review is never built over a partial record.
export async function readAdminLiveReview(env,{filmId=null,storedId=null}={}){
 if((filmId===null)===(storedId===null)||typeof (filmId??storedId)!=='string')throw failed('admin_live_invalid');
 const gate=await filmGate(env),db=database(env);
 const live=await currentGeneration(env);
 if(!live?.programmeRunId)throw failed('programme_unavailable');
 const done=async answer=>{await filmStill(env,gate);return answer;};
 const membersOf=async keys=>(await read(db,MEMBERS_SQL,[json(keys),live.programmeRunId])).map(row=>row.key);
 let target=filmId;
 if(storedId!==null){
  target=(await mapKeys(db,[storedId]))[0].filmId;
  if(target===null)return done({state:'not_member'});
 }
 // Every key a member of this Film can be stored under: its id and the keys its claims spell. Each found member is mapped by the same rule as the queues.
 const claims=await read(db,'SELECT c.scheme AS scheme,c.value AS value FROM film_external_id c WHERE c.film_id=?',[target]);
 const spelled=[...new Set([target,...claims.filter(row=>CLAIM_KEY[row.scheme]).map(row=>CLAIM_KEY[row.scheme](String(row.value)))])];
 const found=await membersOf(spelled);
 const members=found.length?(await mapKeys(db,found)).filter(item=>item.filmId===target):[];
 // AIR-1122: any admitted Film can be reviewed. The owner entry the Film already has is reused whatever key the programme spells it by now, so one Film never gets a second, conflicting title.
 const owned=(await read(db,"WITH RECURSIVE ids(id) AS (SELECT ? UNION SELECT r.from_id FROM film_redirect r JOIN ids ON r.to_film_id=ids.id) SELECT source_key AS key FROM owner_review_entry WHERE kind='film' AND identity_state='verified' AND identity_link IN (SELECT id FROM ids) ORDER BY source_key LIMIT 2",[target])).map(row=>row.key);
 if(owned.length>1||!owned.length&&members.length>1)return done({state:'ambiguous',ownerEntries:owned.length>1});
 let key=owned[0]??members[0]?.key??null;
 // Otherwise the key of its own claims that reads back as this Film: a Letterboxd id, then TMDB.
 if(key===null){
  const rank=item=>!item.startsWith('tmdb')?0:item.startsWith('tmdb_tv:')?2:1;
  const candidates=spelled.filter(item=>item!==target).sort((x,y)=>rank(x)-rank(y)||(x<y?-1:1));
  if(candidates.length)key=(await mapKeys(db,candidates)).find(item=>item.filmId===target)?.key??null;
 }
 if(key===null||storedId!==null&&storedId!==key)return done({state:'not_member'});
 // No owner review here: the caller applies today's overlay, of the revision it will write against.
 const {items,unavailable}=await filmRecords(env,gate,[{key,filmId:target}],{films:{},people:{}});
 const unread=LOCALIZATION_QUEUES.map(code=>unavailable[code]).find(Boolean);
 if(unread)throw failed(unread);
 if(items[0].state)return done({state:'not_member'});
 const aliases=(await read(db,'SELECT a.kind AS kind,a.value AS value,a.provenance_json AS provenance_json FROM film_alias a WHERE a.film_id=? ORDER BY a.kind,a.value',[target]))
  .filter(row=>TITLE_ALIAS_KINDS.includes(row.kind)).map(row=>({value:row.value,provenance:parsed(row.provenance_json)}));
 // A title a source brought is a variant too, also one that arrived after the owner named the Film (ADR 0296 amendment): it is offered, never swapped in.
 for(const row of await read(db,'SELECT s.source AS source,s.value AS value FROM film_localization_source s WHERE s.film_id=? ORDER BY s.source',[target])){
  const same=aliases.find(item=>item.value===row.value);
  if(same)same.provenance={...(same.provenance||{}),imported:row.source};
  else aliases.push({value:row.value,provenance:{source:row.source,imported:row.source,importedOnly:true}});
 }
 return done({state:'member',key,filmId:target,facts:items[0],aliases});
}
function parsed(value){try{return value?JSON.parse(value):null;}catch{return null;}}

// ---- Person facts (section 7) ----

// The batched name-fact reader: ONE statement per kind per call of up to ADMIN_LIVE_BATCH ids, whatever the Person total.
//   records and external keys; the holders of those keys; names with their sources and originals; redirects. Name aliases are one more statement, only when a search asks for them.
// -> Map(personId -> {state:'found', name, externalIds, aliases} | {state:'redirected', to} | {state:'not_found'}), plus `unavailable`.
export async function readAdminLiveNameFacts(env,ids,{aliases=false}={}){
 const held=await personGate(env),gate=await filmGate(env);
 const answer=await nameFacts(env,idList(ids),{aliases});
 await filmStill(env,gate);
 await personStill(held);
 return answer;
}
// `names:false` and `keys:false` leave a kind of fact unread, for a predicate that does not ask it (AIR-1025). `originalFor(recordIds)` limits the original-name read to the Persons it answers true for.
const RECORD_SQL={
 keys:'SELECT r.person_id AS person_id,r.record_id AS record_id,e.scheme AS scheme,e.value AS value,e.trusted AS trusted,e.conflicting AS conflicting,e.source AS source,e.obtained AS obtained,e.observed_at AS observed_at FROM json_each(?) j CROSS JOIN person_record r ON r.person_id=j.value LEFT JOIN person_record_external_id e ON e.record_id=r.record_id',
 bare:'SELECT r.person_id AS person_id,r.record_id AS record_id,NULL AS scheme,NULL AS value FROM json_each(?) j CROSS JOIN person_record r ON r.person_id=j.value',
};
// Sorted here: an ORDER BY in the statement costs rows.
const byRecord=(a,b)=>byText(a.record_id,b.record_id)||byText(a.scheme??'',b.scheme??'')||byText(a.value??'',b.value??'');
async function nameFacts(env,list,{aliases=false,names:wantNames=true,keys:wantKeys=true,originalFor=null}={}){
 const db=database(env),unavailable={};
 const records=groupBy((await read(db,wantKeys?RECORD_SQL.keys:RECORD_SQL.bare,[json(list)])).sort(byRecord),'person_id');
 const found=list.filter(id=>records.has(id)),recordIdsOf=id=>[...new Set(records.get(id).map(row=>row.record_id))];
 const live=[json(found)];
 // A retired Person holds no record, so only an id without one can be a redirect.
 const missing=list.filter(id=>!records.has(id));
 const redirects=new Map(missing.length?(await read(db,'SELECT r.from_id AS from_id,r.to_person_id AS to_person_id FROM json_each(?) j CROSS JOIN person_redirect r ON r.from_id=j.value',[json(missing)])).map(row=>[row.from_id,row.to_person_id]):[]);
 let keys=null,names=null,named=new Map();
 if(wantKeys){
  try{keys=await externalIdProjectionBatch(db,found.map(personId=>({personId,recordIds:recordIdsOf(personId),assertions:records.get(personId).filter(row=>row.scheme!==null)})));}
  catch(error){unavailable['external-id-conflict']=error?.code||'canonical_read_unavailable';}
 }
 if(wantNames)try{
  const some=originalFor?found.filter(id=>originalFor([id,...recordIdsOf(id)])):null;
  let rows;
  if(await personNameTablePresent(db)){
   // ADR 0334: the stored or fallback row, without the original name of a Person the caller did not ask it for.
   const wanted=some===null?null:new Set(some);
   rows=(await readPersonNameRows((sql,params)=>read(db,sql,params),found)).map(row=>wanted&&!wanted.has(row.person_id)?{...row,original:null,stored_original:null}:row);
  }else{
   const original=some===null?PERSON_ORIGINAL_SQL('k.value'):some.length?'CASE WHEN k.value IN (SELECT value FROM json_each(?)) THEN '+PERSON_ORIGINAL_SQL('k.value')+' END':'NULL';
   rows=await read(db,'SELECT k.value AS person_id,'+PERSON_NAME_FACTS_SQL('k.value')+' AS name_facts,'+original+' AS original FROM json_each(?) k',some?.length?[json(some),...live]:live);
  }
  names=new Map(rows.map(row=>[row.person_id,canonicalCreditName(row,declaredLanguage)]));
  if(aliases)named=groupBy(await read(db,"SELECT r.person_id AS person_id,a.value AS value FROM json_each(?) j CROSS JOIN person_record r ON r.person_id=j.value INNER JOIN person_record_alias a ON a.record_id=r.record_id WHERE a.kind='name' ORDER BY r.person_id,a.record_id,a.value",live),'person_id');
 }catch(error){
  for(const code of LOCALIZATION_QUEUES)unavailable[code]=error?.code||'canonical_read_unavailable';
  names=null;
 }
 const items=new Map(list.map(id=>{
  if(redirects.has(id))return [id,{state:'redirected',to:redirects.get(id)}];
  if(!records.has(id))return [id,{state:'not_found'}];
  return [id,{state:'found',name:names?names.get(id):null,externalIds:keys?keys.get(id):null,recordIds:recordIdsOf(id),aliases:aliases&&names?(named.get(id)||[]).map(row=>row.value):null}];
 }));
 return {items,unavailable};
}

// The Person records of the queue library over the facts above. -> {items, unavailable, readAt}
export async function readAdminLivePeople(env,ids,{aliases=false,readAt=new Date().toISOString()}={}){
 const list=idList(ids),held=await personGate(env),gate=await filmGate(env),reviews=await reviewsOf(env);
 const answer=await personRecords(env,list,{aliases},reviews,readAt);
 await filmStill(env,gate);
 await personStill(held);
 return {...answer,readAt};
}
// Today's Person overlay of one owner-review entry over the live accepted name: the stored conflicts plus the `owner_kept` one for a name the owner's reviewed name displaced.
function reviewedSubject(personId,{name,original},entry,at){
 const stored=name?.accepted!=null&&dictionaryNameStatus(name.status)==='reviewed'?{status:'reviewed',value:name.accepted,authority:name.status==='owner'?'owner':null}:null;
 const view=personView({roleId:personId.slice(7),original,cacheName:stored?null:name?.accepted??null,storedReviewed:stored,now:at});
 return adminPersonSubject(view,entry,at);
}
async function personRecords(env,list,{aliases:wantAliases=false,names=true,keys=true,reviewedOriginals=false}={},reviews,readAt){
 const originalFor=reviewedOriginals?ids=>ids.some(id=>reviews.people?.[id]):null;
 const facts=await nameFacts(env,list,{aliases:wantAliases,names,keys,originalFor}),unavailable={...facts.unavailable};
 if(reviews.reason)for(const code of LOCALIZATION_QUEUES)unavailable[code]=reviews.reason;
 const items=[...facts.items].map(([personId,person])=>{
  const base={id:personId,personId};
  if(person.state!=='found')return {...base,...person};
  const {name,externalIds,recordIds}=person;
  // The owner reviews are keyed by role: any record of the Person may be the one they name.
  const own=[...new Set([personId,...recordIds])];
  const entry=reviews.people?.[own.find(id=>reviews.people?.[id])]||null;
  // A name saved on the Person card (canonical owner fact) is the latest owner choice: the snapshot review form is retired in canonical mode, so a stored entry's name is older.
  const carded=name?.status==='owner',owner=carded?null:ownerText(entry);
  const accepted=owner??name?.accepted??null;
  const status=owner?'reviewed':name?.accepted!=null?dictionaryNameStatus(name.status):'missing';
  const original=name?.original??null;
  const subject=entry?reviewedSubject(personId,{name,original},carded?{...entry,localization:null}:entry,readAt):null;
  const reviewed=conflictItems(subject?.localizationConflicts,'review');
  const record={
   ...base,preferred:accepted,original,
   name:name?{state:accepted===null?'absent':'value',value:accepted,tier:owner?'owner':name.status}:{state:'unavailable',value:null},
   aliases:aliasItems([...(person.aliases||[]),...(subject?.aliases||[]).map(item=>item.value),...(Array.isArray(entry?.aliases)?entry.aliases.map(item=>text(item)||text(item?.value)):[])]),
   // The key-conflict rule of the canonical Person card: a rejected assertion, or a key held by another or by several People. The role ids are today's search keys. Unreadable key holders are null, never "none".
   externalIds:externalIds?[...externalIds.map(item=>({scheme:item.scheme,value:item.value,holder:item.holder,conflicting:item.holder==='other'||item.holder==='ambiguous'||item.assertions.some(assertion=>assertion.conflicting)})),...recordIds.map(id=>({scheme:'letterboxd-role',value:id.slice(7),conflicting:false}))]:null,
   identity:{status:'resolved'},
  };
  if(name&&!reviews.reason){record.localization={status,value:accepted};record.localizationConflicts=mergeConflicts(name.status==='owner'?conflictItems(name.conflicts,'canonical'):[],reviewed);}
  return record;
 });
 return {items,unavailable};
}

// ---- the whole programme under one gate ----

const slices=list=>Array.from({length:Math.ceil(list.length/ADMIN_LIVE_BATCH)},(_,at)=>list.slice(at*ADMIN_LIVE_BATCH,(at+1)*ADMIN_LIVE_BATCH));
// The programme inputs both kinds need: the run, the members mapped to Films and the owner reviews. Read on the first call and held for the request that made it (AIR-1037), so the two halves of the
// overview read them once and count one run. The caller that reads them first has opened its film gate before and checks it after, so a move in between refuses the whole request.
export function adminLiveProgrammeSource(env){
 let pending=null;
 const load=async()=>{
  const db=database(env),{runId,keys}=await programmeKeys(env),reviews=await reviewsOf(env);
  let members=[];
  for(const batch of slices(keys))members=members.concat(shown(await mapKeys(db,batch)));
  return {runId,members,reviews};
 };
 return ()=>pending??=load();
}
// Every programme record of one kind: the gates, the membership and the owner reviews are read ONCE, then the facts in batches. -> {kind, runId, readAt, items, unavailable}
// `counting:true` reads a Person's original name only where an owner review needs it: enough for the queue predicates, not for a row on screen.
// `health:true` (Film records only, AIR-1028) adds `stored` to a record with a metadata row and `publishedAt` of the run to the answer.
export async function readAdminLiveProgramme(env,{kind,aliases=false,health=false,counting=false,source=adminLiveProgrammeSource(env),readAt=new Date().toISOString()}={}){
 if(kind!=='film'&&kind!=='person')throw failed('admin_live_invalid');
 const held=kind==='person'?await personGate(env):null,gate=await filmGate(env),db=database(env);
 const {runId,members,reviews}=await source();
 const batches=kind==='film'?slices(members):slices(await holdersOf(db,mappedFilms(members)));
 // The batches are independent point reads of one population: asked together, merged in order (AIR-1037).
 const answers=await Promise.all(batches.map(batch=>kind==='film'?filmRecords(env,gate,batch,reviews,health):personRecords(env,batch,{aliases,reviewedOriginals:counting},reviews,readAt)));
 const items=answers.flatMap(answer=>answer.items),unavailable=Object.assign({},...answers.map(answer=>answer.unavailable));
 const published=health?(await read(db,'SELECT g.published_at AS published_at FROM published_epg_generation g WHERE g.programme_run_id=?',[runId]))[0]?.published_at??null:undefined;
 await filmStill(env,gate);
 if(held)await personStill(held);
 return {kind,runId,readAt,items,unavailable,...(health?{publishedAt:published}:{})};
}

// ---- the all-catalogue counts (AIR-1026) ----

// The counts of the queues SQL can compute without restating a shared rule (ADR 0273 section 4): Film identity, metadata and external id. Each repeats, as one predicate, what `filmRecords` puts on a record for
// src/domain/admin-query.js; tests/admin-live-all-catalogue.mjs holds each count equal to the walk of its list. A retired Film is not counted. Title and name queues are not counted at all.
const ALL_LIVE_FILM='NOT EXISTS (SELECT 1 FROM film_redirect r WHERE r.from_id=f.id) AND '+notRemoved('f.id');
const PROVEN=(...schemes)=>"EXISTS (SELECT 1 FROM film_external_id c WHERE c.film_id=f.id AND c.scheme IN ('"+schemes.join("','")+"') AND c.trusted=1 AND c.conflicting=0)";
const ALL_FILM_COUNTS_SQL='SELECT COUNT(*) AS films,TOTAL(NOT ('+PROVEN('letterboxd')+' AND '+PROVEN('tmdb','tmdb_tv')+')) AS identity_unresolved,TOTAL(NOT EXISTS (SELECT 1 FROM film_metadata m WHERE m.film_id=f.id)) AS metadata_missing,'
 +'TOTAL(EXISTS (SELECT 1 FROM film_external_id c WHERE c.film_id=f.id AND c.conflicting=1)) AS external_id_conflict FROM film f WHERE '+ALL_LIVE_FILM;
const ALL_ENRICHMENT_COUNTS_SQL="SELECT COUNT(DISTINCT f.film_id) AS evaluated,COUNT(DISTINCT CASE WHEN f.part IN ('core','credits') AND f.status='needs_attention' THEN f.film_id END) AS failed FROM catalog_enrichment_state f WHERE NOT EXISTS (SELECT 1 FROM film_redirect r WHERE r.from_id=f.film_id)";
// The Person total is one index count. -> {films, people, counts, evaluated, unavailable, personUnavailable, readAt}. A count that could not be read is absent and named in `unavailable`, never zero.
export async function countAdminLiveCatalogue(env,{readAt=new Date().toISOString()}={}){
 const gate=await filmGate(env),db=database(env),unavailable={},counts={};
 const row=(await removalAware(sql=>read(db,sql(ALL_FILM_COUNTS_SQL),[])))[0];
 counts['identity-unresolved']=Number(row.identity_unresolved);
 counts['metadata-missing']=Number(row.metadata_missing);
 counts['external-id-conflict']=Number(row.external_id_conflict);
 let evaluated=null;
 try{
  const state=(await read(db,ALL_ENRICHMENT_COUNTS_SQL,[]))[0];
  counts['metadata-failed']=Number(state.failed);evaluated=Number(state.evaluated);
 }catch(fault){unavailable['metadata-failed']=fault.code;}
 let people=null,personUnavailable=null;
 try{
  const held=await personGate(env);
  people=Number((await read(db,'SELECT COUNT(DISTINCT r.person_id) AS n FROM person_record r',[]))[0].n);
  await personStill(held);
 }catch(error){
  if(error?.code!=='person_authority_legacy')throw error;
  personUnavailable=error.code;
 }
 await filmStill(env,gate);
 return {films:Number(row.films),people,counts,evaluated,unavailable,personUnavailable,readAt};
}

// ---- one page of a Person queue (AIR-1025; all catalogue AIR-1026) ----

// 200 keeps a page of People under the row limit of ADR 0273 section 7; a queue-scoped search reads the whole facts of every match of the batch.
export const ADMIN_LIVE_PERSON_BATCH=200;
// One keyset batch of the programme People, or of all catalogue People (`population:'all'`, ADR 0273 section 4: at most ADMIN_LIVE_BATCH, no total), under ONE gate. `matches(records, query)` is the caller's queue predicate (and text match). The batch is judged on the facts the queue asks (`names` / `keys`);
// only the Persons that will be served (or, with a query, the queue matches of the batch) are read whole. -> {runId, readAt, total, examined, items, next, unavailable}
export async function readAdminLivePersonQueue(env,{queue,population='programme',query=null,after=null,limit,matches,readAt=new Date().toISOString()}){
 const held=await personGate(env),gate=await filmGate(env),db=database(env);
 const all=population==='all',size=all?ADMIN_LIVE_BATCH:ADMIN_LIVE_PERSON_BATCH;
 let runId=null,holders=null,rest;
 if(all)rest=(await read(db,ALL_PEOPLE_SQL,[after??'',size+1])).map(row=>row.person_id);
 else{
  const programme=await programmeKeys(env);
  runId=programme.runId;
  holders=await holdersOf(db,mappedFilms(await mapKeys(db,programme.keys)));
  rest=holders.filter(id=>byText(id,after??'')>0);
 }
 const batch=rest.slice(0,size);
 const byKeys=queue==='external-id-conflict',reviews=await reviewsOf(env);
 const judged=await personRecords(env,batch,{names:!byKeys,keys:byKeys,reviewedOriginals:true},reviews,readAt);
 let items=[];
 if(!judged.unavailable[queue]){
  const chosen=matches(judged.items,null).map(item=>item.id),wanted=query===null?chosen.slice(0,limit):chosen;
  if(wanted.length){
   const whole=await personRecords(env,wanted,{aliases:query!==null},reviews,readAt);
   items=matches(whole.items,query);
  }
  judged.more=query===null&&chosen.length>limit;
 }
 await filmStill(env,gate);
 await personStill(held);
 const next=judged.more||items.length>limit?items[Math.min(items.length,limit)-1]?.id??null:rest.length>batch.length?batch[batch.length-1]:null;
 // A page cut at the limit counts the People up to its cursor only: the next page examines the rest.
 const examined=judged.more||items.length>limit?batch.indexOf(next)+1:batch.length;
 return {runId,readAt,total:holders?holders.length:null,examined,items:items.slice(0,limit),next,unavailable:judged.unavailable};
}

// The Films of these programme member keys, by the same mapping as every Admin read (AIR-1310).
export async function adminLiveFilmIds(env,keys){return mappedFilms(shown(await mapKeys(database(env),keys)));}

// ---- duplicate candidates (AIR-1113, ADR 0296 decision 5; AIR-1310) ----

// Two records of the two People carry different values of one native key (ADR 0242): the merge writer refuses such a pair, so it is not offered.
function nativeKeysDiffer(left,right){
 for(const [scheme,values] of left){
  const other=right.get(scheme);
  if(other&&new Set([...values,...other]).size>1)return true;
 }
 return false;
}
// AIR-1311: both People hold trusted TMDB person ids (native, or a bridge claim of the name link) and none is common: two different humans.
function tmdbIdsDiffer(left,right){
 const ids=person=>new Set((person?.keys||[]).filter(key=>key.scheme==='tmdb_person').map(key=>key.value));
 const a=ids(left),b=ids(right);
 return a.size>0&&b.size>0&&![...a].some(value=>b.has(value));
}
function backlogReport(json){
 try{const {mode,done,films,filmsFailed,tmdbCalls,counts,updatedAt}=JSON.parse(json);return {mode,done,films,filmsFailed,tmdbCalls,counts,updatedAt};}catch{return null;}
}
// Computed on every read, stored nowhere: every Person credited on a programme Film (any role and billing place) against the whole catalogue by a full normalized name of the term index. A shared name alone is a candidate only, never identity proof.
// AIR-1119: a pair the owner declared different (`person_duplicate_dismissal`, a queue preference, not identity evidence) is listed in `dismissed` instead of `pairs`, so it can be taken back.
// AIR-1310: `auto` holds the pairs that merge by themselves (one name and one shared Film, judged by `judgeSameFilmName`); `pairs` is what is left to the owner.
// -> {runId, readAt, pairs, dismissed, auto, autoEnabled} (pairs of ids in the order of the shared name), or empty lists and `unavailable` while the term index is not open (never "no duplicates").
export async function readAdminLivePersonDuplicates(env,{readAt=new Date().toISOString()}={}){
 const held=await personGate(env),gate=await filmGate(env),db=database(env);
 const autoEnabled=env?.PERSON_AUTO_MERGE==='on';
 let ready;
 try{ready=readyVerdict((await many(db,READY_SQL,[]))[0]);}
 catch(error){
  if(!NO_SUCH_SCHEMA.test(String(error?.message||error?.cause?.message||error)))throw failed('canonical_read_unavailable',error);
  ready={state:'unbuilt'};
 }
 if(ready.state!=='open')return {runId:null,readAt,pairs:[],dismissed:[],auto:[],autoEnabled,unavailable:'person_search_index_unbuilt'};
 const {runId,keys}=await programmeKeys(env);
 const rows=await readNamesakes(db,await readFilmPeople(db,mappedFilms(await mapKeys(db,keys)),read),read);
 const found=new Map();
 for(const row of rows.sort((a,b)=>byText(a.term,b.term)||byText(a.ids[0],b.ids[0])||byText(a.ids[1],b.ids[1]))){
  const pair=[...row.ids].sort(byText);
  if(!found.has(pair.join('\u0000')))found.set(pair.join('\u0000'),pair);
 }
 const involved=[...new Set([...found.values()].flat())];
 const facts=await readSameFilmFacts(db,involved);
 const groupOf=new Map();
 judgeSameFilmName(facts).forEach((group,at)=>{if(!group.refused)for(const id of group.personIds)groupOf.set(id,at);});
 const pairs=[],dismissed=[],auto=[];
 const factOf=new Map(facts.persons.map(person=>[person.id,person]));
 for(const [key,pair] of found){
  if(nativeKeysDiffer(facts.natives.get(pair[0]),facts.natives.get(pair[1]))||tmdbIdsDiffer(factOf.get(pair[0]),factOf.get(pair[1])))continue;
  if(facts.dismissed.has(key))dismissed.push(pair);
  else if(groupOf.has(pair[0])&&groupOf.get(pair[0])===groupOf.get(pair[1]))auto.push(pair);
  else pairs.push(pair);
 }
 await filmStill(env,gate);
 await personStill(held);
 // AIR-1311: the counts of the backlog run of the English-name link, once it has a state (one row)
 const backlog=(await many(db,"SELECT summary_json FROM projection_run WHERE projection='person_name_link_backlog'",[]))[0]?.summary_json;
 return {runId,readAt,pairs,dismissed,auto,autoEnabled,...(backlog?{nameLinkBacklog:backlogReport(backlog)}:{})};
}
