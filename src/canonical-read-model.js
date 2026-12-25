// AIR-372 / ADR 0099 (Accepted), decisions 3 and 5. The canonical Film/Person BULK READ MODEL over D1, for the future UI, API, Admin, Finds,
// film page and person filmography readers. Inactive: nothing in the Worker imports this module (it is not bundled, no route calls it), so
// while the marker is legacy (the explicit local stand-in; r2 and prepared are refused, ADR 0162) every existing reader is unchanged. It only reads: no write, no repair, no R2 access.
// - canonicalReaderMode is the gate a future route calls: legacy (the local stand-in only) -> 'existing' (the current runtime answers), open -> 'd1',
//   held, unreadable or malformed -> throws (fail closed, never R2).
// - readFilms/readPersons answer an id SET in a fixed number of queries per chunk of 80 ids (no per-id query), resolve redirects in bounded
//   rounds with cycle detection, resolve every title and name as owner > reviewed dictionary > automatic through src/localization-sources.js
//   (the owner value comes from owner_review_entry, which stays authoritative in its own domain), and re-read the marker generation after
//   the reads so a result that straddles a marker move is refused (film_person_generation_moved).
// - Person grouping stays derived (ADR 0058/0059/0062): a Person is the role-specific record person:<role>/<key>; nothing here merges people.
import {database,failed,many,readAuthority,readServedMarker,readSource} from './film-person-authority.js';
import {ACTIVE_FILM_TITLE_POLICY,filmTitlePolicyId} from './film-title-policy.js';
import {loadLocalizationInputs,localizationInputsFromRows,ownerCandidatesFromEntries,resolveLocalization,resolveFilmTitle} from './localization-sources.js';
import {catalogReaderGate} from './canonical-catalog-reader.js';

export const CANONICAL_READ_MAX_IDS=200;
export const CANONICAL_REDIRECT_DEPTH=8;
export const CANONICAL_FILMOGRAPHY_CAP=500;
// The total number of retired ids (redirect ancestors) one read call may collect to find owner decisions; more fails closed (canonical_read_owner_fanin).
export const CANONICAL_OWNER_ANCESTOR_CAP=300;
export const CANONICAL_READ_CHUNK=80;
const FILM=/^film:.+/,PERSON=/^person:[a-z_]+\/.+/;

// legacy (the explicit local stand-in only; r2 and prepared markers are refused, ADR 0162) keeps the existing runtime; open reads D1; held and every unreadable state throw (film_person_held / film_person_unavailable).
// AIR-374 P4: the gate itself lives in canonical-catalog-reader.js (the one module the Worker bundles) so the Worker routes and this model share one implementation.
export const canonicalReaderMode=catalogReaderGate;

async function gateD1(env){
 const gate=await readAuthority(env);
 if(readSource(gate)!=='d1')throw failed('canonical_read_not_authoritative');
 return gate;
}
async function confirm(env,gate){
 const again=await readServedMarker(env);
 if(again.state!=='open'||again.generation!==gate.generation)throw failed('film_person_generation_moved');
}

function ids(values,pattern){
 if(!Array.isArray(values))throw failed('canonical_read_invalid');
 const list=[...new Set(values)];
 for(const id of list)if(typeof id!=='string'||!pattern.test(id))throw failed('canonical_read_invalid');
 if(list.length>CANONICAL_READ_MAX_IDS)throw failed('canonical_read_bounded');
 return list;
}
// One query per chunk of 80 ids; the /*ids*/ marker is replaced by the placeholders of the chunk (repeated parameters allowed).
async function chunked(db,sql,list,extra=[]){
 if(!list.length)return [];
 const marks=sql.split('/*ids*/').length-1,out=[];
 for(let at=0;at<list.length;at+=CANONICAL_READ_CHUNK){
  const chunk=list.slice(at,at+CANONICAL_READ_CHUNK),place=chunk.map(()=>'?').join(',');
  try{out.push(...await many(db,sql.replaceAll('/*ids*/',place),[...Array(marks).fill(chunk).flat(),...extra]));}
  catch(error){throw failed('canonical_read_unavailable',error);}
 }
 return out;
}
const flag=value=>value===1||value===true;
const group=(rows,key)=>{const out=new Map();for(const row of rows){const id=row[key];if(!out.has(id))out.set(id,[]);out.get(id).push(row);}return out;};

// ownerCandidatesFromEntries lives in localization-sources.js (shared with the offline dimension parity reader) and is re-exported here unchanged.
export {ownerCandidatesFromEntries};
async function ownerEntries(db,kind,links){
 if(!links.length)return [];
 const out=[];
 for(let at=0;at<links.length;at+=CANONICAL_READ_CHUNK){
  const chunk=links.slice(at,at+CANONICAL_READ_CHUNK);
  try{out.push(...await many(db,"SELECT kind,source_key,identity_link,identity_state,payload_json,generation FROM owner_review_entry WHERE kind=? AND identity_state='verified' AND identity_link IN ("+chunk.map(()=>'?').join(',')+') ORDER BY source_key',[kind,...chunk]));}
  catch(error){throw failed('canonical_read_owner_unavailable',error);}
 }
 return out;
}
// Every id that redirects, through any chain, to one of the survivors (bounded rounds, one query per chunk per round). A chain that loops back or
// is deeper than the cap is ambiguous and fails closed: the owner decisions of the retired ids cannot be proven complete.
async function retiredIds(db,survivors){
 const links=new Map(survivors.map(id=>[id,[id]]));
 const owner=new Map(survivors.map(id=>[id,id]));
 let frontier=[...survivors],used=0,usedBefore=0;
 for(let round=0;frontier.length;round++){
  if(round>=CANONICAL_REDIRECT_DEPTH)throw failed('canonical_read_owner_redirect');
  // The budget is enforced before a result set is consumed: each chunk reads at most (remaining + 1) rows, so one more than the cap is the most that is ever read.
  const rows=[];
  for(let at=0;at<frontier.length;at+=CANONICAL_READ_CHUNK){
   const chunk=frontier.slice(at,at+CANONICAL_READ_CHUNK),room=CANONICAL_OWNER_ANCESTOR_CAP-used+1;
   try{rows.push(...await many(db,'SELECT from_id,to_film_id FROM film_redirect WHERE to_film_id IN ('+chunk.map(()=>'?').join(',')+') ORDER BY from_id LIMIT ?',[...chunk,room]));}
   catch(error){throw failed('canonical_read_unavailable',error);}
   used=rows.length+usedBefore;
   if(used>CANONICAL_OWNER_ANCESTOR_CAP)throw failed('canonical_read_owner_fanin');
  }
  usedBefore=used;
  frontier=[];
  for(const row of rows){
   const survivor=owner.get(row.to_film_id);
   if(survivor===undefined)continue;
   if(owner.has(row.from_id))throw failed('canonical_read_owner_redirect');
   owner.set(row.from_id,survivor);links.get(survivor).push(row.from_id);frontier.push(row.from_id);
  }
 }
 return links;
}

// ADR 0218 D1 (AIR-662): the owner evidence of a Film read is AUTHORITATIVE only when the owner-review marker is d1 (writes open or held, the marker semantics of owner-review-d1.js) at the SAME
// generation before and after the entries are read, and every consumed row carries that generation. Only then may a marked owner projection row be read as a stale projection
// (no entry backing it = revoked). An r2 or absent marker, an unreadable table, a moved marker or a torn row generation is unproved: the marked row stays an owner input (never a proved revocation).
const OWNER_MARKER_SQL='SELECT mode,generation,writes FROM owner_review_authority WHERE id=1';
const ownerMarkerOf=row=>row&&row.mode==='d1'&&(row.writes==='open'||row.writes==='held')?{generation:Number(row.generation)}:null;
async function ownerMarker(db){
 try{return ownerMarkerOf((await many(db,OWNER_MARKER_SQL))[0]);}
 catch{return null;}
}
async function filmOwnerEvidence(db,links){
 const before=await ownerMarker(db);
 const entries=await ownerEntries(db,'film',links);
 const after=await ownerMarker(db);
 const authoritative=!!before&&!!after&&before.generation===after.generation&&entries.every(row=>Number(row.generation)===before.generation);
 return {entries,authoritative};
}

async function resolved(env,db,kind,list,policy=ACTIVE_FILM_TITLE_POLICY){
 if(!list.length)return new Map();
 const links=kind==='film'?await retiredIds(db,list):new Map(list.map(id=>[id,[id]]));
 const linkList=[...new Set([...links.values()].flat())];
 // Person behaviour is unchanged: no marked projection exists there and the proof is not asked.
 const {entries,authoritative}=kind==='film'?await filmOwnerEvidence(db,linkList):{entries:await ownerEntries(db,kind,linkList),authoritative:false};
 const inputs=await loadLocalizationInputs(env,kind,list,{ownerRead:authoritative});
 return resolveEntries(kind,list,links,entries,inputs,policy);
}
// Pure: the precedence over rows already read. `links` is Map(id -> the ids whose owner decisions belong to it).
function resolveEntries(kind,list,links,entries,inputs,policy){
 const candidates=ownerCandidatesFromEntries(entries);
 const out=new Map();
 for(const id of list){
  const input=inputs.get(id);
  let owned=links.get(id).flatMap(link=>candidates.get(link)||[]);
  // Person: the latest owner choice wins. A name saved on the card (owner dimension) retires every stored review that is not newer than it. Film values are unchanged.
  if(kind==='person'&&input.owner)owned=owned.filter(item=>Date.parse(item.at)>Date.parse(input.owner.at));
  const distinct=[...new Set(owned.map(item=>item.value))];
  if(distinct.length>1){
   // Conflicting owner values on one entity: no value is chosen and no lower tier replaces them; the conflict is the visible outcome.
   out.set(id,{value:null,tier:'owner_conflict',source:null,held:[],rejected:[],ownerConflict:owned.map(item=>({value:item.value,sourceKey:item.sourceKey,link:item.link,at:item.at}))});
   continue;
  }
  if(owned.length)input.owner={value:owned[0].value,at:owned.map(item=>item.at).filter(Boolean).sort().at(-1)??null};
  const value=kind==='film'?resolveFilmTitle(input,policy):resolveLocalization(input);
  out.set(id,{value:value.value,tier:value.tier,source:value.source,held:value.held,rejected:value.rejected});
 }
 return out;
}

// Redirects for a set of requested ids, in bounded rounds (one query per chunk per round). A chain that loops or runs past the depth is reported, never followed.
export async function resolveRedirects(env,requested){
 const db=database(env);
 const list=ids(requested,FILM);
 const state=new Map(list.map(id=>[id,{id,chain:[],seen:new Set([id]),state:'direct'}]));
 let open=[...state.values()];
 for(let round=0;round<CANONICAL_REDIRECT_DEPTH&&open.length;round++){
  const rows=await chunked(db,'SELECT from_id,to_film_id FROM film_redirect WHERE from_id IN (/*ids*/)',[...new Set(open.map(item=>item.id))]);
  const next=new Map(rows.map(row=>[row.from_id,row.to_film_id]));
  const still=[];
  for(const item of open){
   const target=next.get(item.id);
   if(target===undefined)continue;
   if(item.seen.has(target)){item.state='cycle';continue;}
   item.chain.push(item.id);item.seen.add(target);item.id=target;item.state='redirected';still.push(item);
  }
  open=still;
 }
 for(const item of open){
  const rows=await chunked(db,'SELECT from_id FROM film_redirect WHERE from_id IN (/*ids*/)',[item.id]);
  if(rows.length)item.state='too_deep';
 }
 return new Map([...state].map(([requestedId,item])=>[requestedId,{id:item.id,chain:item.chain,state:item.state}]));
}

// Films by id set: the canonical record, typed external ids, aliases, metadata, watchlist membership, credits with the resolved name of each Person.
// The result is {generation, items: Map(requestedId -> view | null)}. An id that is a redirect answers its survivor with the chain; a loop or a too
// deep chain answers {state:'cycle'|'too_deep'}; an unknown id answers null.
// `withCredits:false` (AIR-997) skips the credit rows and their names for a caller that reads credits by its own bounded selection: `credits` is then null.
export async function readFilms(env,requested,{policy=ACTIVE_FILM_TITLE_POLICY,withCredits=true}={}){
 const gate=await gateD1(env);
 const db=database(env);
 const list=ids(requested,FILM);
 const redirects=await resolveRedirects(env,list);
 const targets=[...new Set([...redirects.values()].filter(item=>item.state==='direct'||item.state==='redirected').map(item=>item.id))];
 const [rows,externals,aliases,metadata,credits,titles]=await Promise.all([
  chunked(db,'SELECT f.id,f.canonical_identity,f.original_title,f.contract_version,COALESCE(r.revision,0) revision,(SELECT 1 FROM watchlist_film w WHERE w.film_id=f.id) in_watchlist FROM film f LEFT JOIN canonical_revision r ON r.kind=\'film\' AND r.id=f.id WHERE f.id IN (/*ids*/)',targets),
  chunked(db,'SELECT film_id,scheme,value,trusted,conflicting FROM film_external_id WHERE film_id IN (/*ids*/) ORDER BY film_id,scheme,value',targets),
  chunked(db,'SELECT film_id,kind,value FROM film_alias WHERE film_id IN (/*ids*/) ORDER BY film_id,kind,value',targets),
  chunked(db,'SELECT film_id,year,runtime,genres_json,url,poster,synopsis FROM film_metadata WHERE film_id IN (/*ids*/)',targets),
  withCredits?chunked(db,'SELECT film_id,person_id,role,ordinal FROM film_person_credit WHERE film_id IN (/*ids*/) ORDER BY film_id,role DESC,ordinal',targets):[],
  resolved(env,db,'film',targets,policy),
 ]);
 const people=await resolved(env,db,'person',[...new Set(credits.map(row=>row.person_id))]);
 await confirm(env,gate);
 const byExternal=group(externals,'film_id'),byAlias=group(aliases,'film_id'),byCredit=group(credits,'film_id'),byMeta=new Map(metadata.map(row=>[row.film_id,row]));
 const views=new Map(rows.map(row=>{
  const meta=byMeta.get(row.id);
  let genres=[];try{genres=JSON.parse(meta?.genres_json||'[]');}catch{}
  return [row.id,{
   id:row.id,canonicalIdentity:row.canonical_identity??null,originalTitle:row.original_title??null,contractVersion:row.contract_version,revision:Number(row.revision),
   title:titles.get(row.id),
   externalIds:(byExternal.get(row.id)||[]).map(item=>({scheme:item.scheme,value:String(item.value),trusted:flag(item.trusted),conflicting:flag(item.conflicting)})),
   aliases:(byAlias.get(row.id)||[]).map(item=>({kind:item.kind,value:item.value})),
   metadata:meta?{year:meta.year??null,runtime:meta.runtime??null,genres,url:meta.url??null,poster:meta.poster??null,synopsis:meta.synopsis??null}:null,
   inWatchlist:flag(row.in_watchlist),
   credits:withCredits?(byCredit.get(row.id)||[]).map(item=>({personId:item.person_id,role:item.role,ordinal:item.ordinal,name:people.get(item.person_id)})):null,
  }];
 }));
 const items=new Map();
 for(const id of list){
  const redirect=redirects.get(id);
  if(redirect.state==='cycle'||redirect.state==='too_deep'){items.set(id,{state:redirect.state,chain:redirect.chain});continue;}
  const view=views.get(redirect.id);
  items.set(id,view?{...view,requested:id,redirect:redirect.state==='redirected'?{chain:redirect.chain,to:redirect.id}:null}:null);
 }
 return {generation:gate.generation,items};
}

// AIR-809 (ADR 0243 decision 2, slice S5a): the current display title of up to CANONICAL_READ_MAX_IDS Films, by the SAME `resolved()` responsibility readFilms uses
// (owner evidence with its authority proof, `owner_conflict` as a typed outcome with no lower tier chosen, then resolveLocalization). It reads the CURRENT title even when the
// stored localization projection or the search index is stale. The Ratings bridge (src/ratings-film-labels.js) and the Events title presentation call it; the dark search reader injects it. It writes nothing and makes no external call.
// -> {generation, resolverVersion, titles: Map(filmId -> {value, tier, source, held, rejected, ownerConflict?})}; tier 'owner_conflict' is title_conflict, tier 'none' with no value is title_missing.
// `resolverVersion` is the wire identity of the active display-title policy (`filmTitlePolicyId(ACTIVE_FILM_TITLE_POLICY)` of src/film-title-policy.js, `film_russian_first/v1`).
export async function displayTitles(env,requested,proven,{policy=ACTIVE_FILM_TITLE_POLICY}={}){
 const gate=proven?.state==='open'&&Number.isInteger(proven.generation)?proven:await gateD1(env);
 const db=database(env);
 const list=ids(requested,FILM);
 const titles=await resolved(env,db,'film',list,policy);
 await confirm(env,gate);
 return {generation:gate.generation,resolverVersion:filmTitlePolicyId(policy),titles};
}

// AIR-833 (ADR 0245 decision 5): the current display name of up to CANONICAL_READ_MAX_IDS Persons, by the SAME `resolved()` responsibility readPersons uses (owner evidence, owner_conflict as a typed outcome,
// then the reviewed dictionary and automatic tiers), WITHOUT readPersons' filmography. A caller with a large cast resolves it in bounded batches of CANONICAL_READ_CHUNK. Reads only; the marker generation is
// re-read after the reads. -> {generation, names: Map(personId -> {value, tier, source, held, rejected, ownerConflict?})}
export async function displayPersonNames(env,requested){
 const gate=await gateD1(env);
 const db=database(env);
 const list=ids(requested,PERSON);
 const names=await resolved(env,db,'person',list);
 await confirm(env,gate);
 return {generation:gate.generation,names};
}

const personRole=id=>id.slice('person:'.length,id.indexOf('/'));
// Persons by id set: the role-specific record, typed external ids, aliases, the resolved name and a bounded filmography (CANONICAL_FILMOGRAPHY_CAP
// credit rows for the whole call, `truncated` says so). The film titles of the filmography are resolved in bulk with the same precedence.
export async function readPersons(env,requested){
 const gate=await gateD1(env);
 const db=database(env);
 const list=ids(requested,PERSON);
 const [rows,externals,aliases,credits,names]=await Promise.all([
  chunked(db,'SELECT p.id,p.role_id,p.contract_version,COALESCE(r.revision,0) revision FROM person p LEFT JOIN canonical_revision r ON r.kind=\'person\' AND r.id=p.id WHERE p.id IN (/*ids*/)',list),
  chunked(db,'SELECT person_id,scheme,value,trusted,conflicting FROM person_external_id WHERE person_id IN (/*ids*/) ORDER BY person_id,scheme,value',list),
  chunked(db,'SELECT person_id,kind,value FROM person_alias WHERE person_id IN (/*ids*/) ORDER BY person_id,kind,value',list),
  boundedCredits(db,list),
  resolved(env,db,'person',list),
 ]);
 const films=await resolved(env,db,'film',[...new Set(credits.rows.map(row=>row.film_id))]);
 await confirm(env,gate);
 const byExternal=group(externals,'person_id'),byAlias=group(aliases,'person_id'),byCredit=group(credits.rows,'person_id');
 const items=new Map(list.map(id=>[id,null]));
 for(const row of rows){
  items.set(row.id,{
   id:row.id,role:personRole(row.id),source:row.id.startsWith('person:tmdb_')?'tmdb':'letterboxd',roleId:row.role_id,contractVersion:row.contract_version,revision:Number(row.revision),
   name:names.get(row.id),
   externalIds:(byExternal.get(row.id)||[]).map(item=>({scheme:item.scheme,value:String(item.value),trusted:flag(item.trusted),conflicting:flag(item.conflicting)})),
   aliases:(byAlias.get(row.id)||[]).map(item=>({kind:item.kind,value:item.value})),
   filmography:(byCredit.get(row.id)||[]).map(item=>({filmId:item.film_id,role:item.role,ordinal:item.ordinal,title:films.get(item.film_id)})),
  });
 }
 return {generation:gate.generation,truncated:credits.truncated,items};
}
async function boundedCredits(db,list){
 if(!list.length)return {rows:[],truncated:false};
 const rows=[];
 for(let at=0;at<list.length;at+=CANONICAL_READ_CHUNK){
  const chunk=list.slice(at,at+CANONICAL_READ_CHUNK),room=CANONICAL_FILMOGRAPHY_CAP+1-rows.length;
  if(room<=0)break;
  try{rows.push(...await many(db,'SELECT person_id,film_id,role,ordinal FROM film_person_credit WHERE person_id IN ('+chunk.map(()=>'?').join(',')+') ORDER BY person_id,role,ordinal,film_id LIMIT ?',[...chunk,room]));}
  catch(error){throw failed('canonical_read_unavailable',error);}
 }
 const truncated=rows.length>CANONICAL_FILMOGRAPHY_CAP;
 return {rows:truncated?rows.slice(0,CANONICAL_FILMOGRAPHY_CAP):rows,truncated};
}

// AIR-649: the base part of the typed Film detail read for ONE surviving Film, as statements for the caller's single D1 batch (one snapshot, so the owner marker needs no before/after read and
// every row agrees) and a pure assembly by the same rules as readFilms and displayTitles. It covers the ordinary case only: `assemble` THROWS on anything those readers treat specially (a
// redirected or missing Film, a looping, too deep or too wide retired-id set), and the caller then runs them unchanged. It reads only what the detail answer serves.
// -> {specs, assemble(answers) -> {title, item:{id, originalTitle, aliases (owner variants only), metadata, credits}}}; `title` is the displayTitles entry, `credits` null without `withCredits`.
export function filmDetailRead(filmId,{withCredits,policy=ACTIVE_FILM_TITLE_POLICY}={}){
 // Every id that redirects to the Film, itself at depth 0, read one level past the depth that is refused.
 const UP='SELECT * FROM (WITH RECURSIVE up(id,d) AS (SELECT ?,0 UNION ALL SELECT r.from_id,u.d+1 FROM up u CROSS JOIN film_redirect r ON r.to_film_id=u.id WHERE u.d<'+CANONICAL_REDIRECT_DEPTH+' LIMIT '+(CANONICAL_OWNER_ANCESTOR_CAP+2)+') ';
 const CAST='(SELECT person_id FROM film_person_credit WHERE film_id=?)';
 const ENTRIES="SELECT kind,source_key,identity_link,identity_state,payload_json,generation FROM owner_review_entry WHERE identity_state='verified'";
 const dimensions=(table,column,where)=>'SELECT '+column+' id,status,source,source_version,provenance_json,value,authority,updated_at FROM '+table+" WHERE dimension='localization' AND "+column+where;
 const sources=(table,column,where)=>'SELECT '+column+' id,source,value,source_version,provenance_json,observed_at FROM '+table+' WHERE '+column+where;
 const specs=[
  ['SELECT id,original_title FROM film WHERE id=?',[filmId],'one'],
  ['SELECT year,runtime,genres_json,url,poster,synopsis FROM film_metadata WHERE film_id=?',[filmId],'one'],
  // AIR-1122: the owner's title variants, the only alias kind the detail answer serves (ADR 0273 amendment 7).
  ["SELECT kind,value FROM film_alias WHERE film_id=? AND kind='owner_title' ORDER BY value",[filmId],'many'],
  [UP+'SELECT id,d FROM up)',[filmId],'many'],
  ['SELECT to_film_id FROM film_redirect WHERE from_id=?',[filmId],'one'],
  [OWNER_MARKER_SQL,[],'one'],
  [UP+ENTRIES+" AND +kind='film' AND identity_link IN (SELECT id FROM up) ORDER BY source_key)",[filmId],'many'],
  [dimensions('film_dimension','film_id','=?'),[filmId],'many'],
  [sources('film_localization_source','film_id','=?'),[filmId],'many'],
  ...(withCredits?[
   ['SELECT person_id,role,ordinal FROM film_person_credit WHERE film_id=? ORDER BY role DESC,ordinal',[filmId],'many'],
   [ENTRIES+" AND +kind='person' AND identity_link IN "+CAST+' ORDER BY source_key',[filmId],'many'],
   [dimensions('person_dimension','person_id',' IN '+CAST),[filmId],'many'],
   [sources('person_localization_source','person_id',' IN '+CAST),[filmId],'many'],
  ]:[]),
 ];
 return {specs,assemble([row,meta,aliases,ancestors,redirect,marker,entries,filmDimensions,filmSources,credits,personEntries,personDimensions,personSources]){
  const links=ancestors.map(item=>item.id);
  if(!row||redirect||links.length-1>CANONICAL_OWNER_ANCESTOR_CAP||new Set(links).size!==links.length||ancestors.some(item=>Number(item.d)>=CANONICAL_REDIRECT_DEPTH))throw failed('canonical_read_unavailable');
  const owner=ownerMarkerOf(marker);
  const ownerRead=!!owner&&entries.every(entry=>Number(entry.generation)===owner.generation);
  const title=resolveEntries('film',[filmId],new Map([[filmId,links]]),entries,localizationInputsFromRows([filmId],filmDimensions,filmSources,{ownerRead}),policy).get(filmId);
  let cast=null;
  if(withCredits){
   const persons=[...new Set(credits.map(item=>item.person_id))];
   const names=resolveEntries('person',persons,new Map(persons.map(id=>[id,[id]])),personEntries,localizationInputsFromRows(persons,personDimensions,personSources),policy);
   cast=credits.map(item=>({personId:item.person_id,role:item.role,ordinal:item.ordinal,name:names.get(item.person_id)}));
  }
  let genres=[];try{genres=JSON.parse(meta?.genres_json||'[]');}catch{}
  return {title,item:{id:row.id,originalTitle:row.original_title??null,aliases:aliases.map(item=>({kind:item.kind,value:item.value})),metadata:meta?{year:meta.year??null,runtime:meta.runtime??null,genres,url:meta.url??null,poster:meta.poster??null,synopsis:meta.synopsis??null}:null,credits:cast}};
 }};
}
