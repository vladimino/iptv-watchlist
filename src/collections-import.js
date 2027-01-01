// ADR 0321 decision 6 (AIR-1260): the bounded Collections import. Items are stored first (src/collections-store.js); each step resolves some pending ones by film.id or a trusted external identity, or admits a
// verified TMDB movie through the one admission coordinator. A title and a year are never identity. No queue or scheduler: the owner repeats the call until nothing is pending.
// A definite answer ends an item. A temporary failure (TMDB, the coordinator, a lost race) leaves it pending, so a later call tries it again.
import {database,many,one} from './film-person-authority.js';
import {callBudget,inTmdbGroups,withOneWake} from './call-budget.js';
import {CollectionsError,answerImportItem,finishImport,getCollection,openImport,readActiveMembers,readImport,readImportItem,settleImportItems,survivorsOf} from './collections-store.js';
import {SYSTEMIC,TMDB_COLLECTIONS_PROOF_KIND,admitTmdbMany,collectionsProofDigest,excludedTmdbMovie} from './film-admission-unified.js';
import {policyExcludedPresentedFilm as presentedFilmPolicy} from './presented-film-policy.js';

// One step stays far under the Worker's D1 query and subrequest limits: an admission costs tens of queries and one TMDB request.
export const IMPORT_STEP_ITEMS=50;
export const IMPORT_STEP_ADMISSIONS=5;
// One owner run of /mcp/site takes steps until a budget ends. The weights are D1 queries above what tests/collections-api.mjs measures for one item;
// 7,500 keeps a quarter of the 10,000 queries (and subrequests) of one Workers Paid invocation free. The time budget keeps one client call short.
export const IMPORT_RUN_QUERY_BUDGET=7500,IMPORT_RUN_TIME_BUDGET_MS=45000;
export const IMPORT_ADMISSION_QUERIES=140,IMPORT_ITEM_QUERIES=10;
// This many temporary failures with nothing settled between them ends a run: the source is likely out.
export const IMPORT_RUN_BARREN_LIMIT=2*IMPORT_STEP_ADMISSIONS;
const REASONS_SHOWN=50;
const TMDB_ID=/^[1-9]\d{0,11}$/;
const SCHEME=/^[a-z][a-z0-9_]{0,39}$/;
// The movie id travels as `tmdbId`; a retired id is never an identity.
const SCHEMES_REFUSED=new Set(['tmdb','tmdb_dead']);
const ITEM_KEYS=['itemKey','filmId','tmdbId','externalScheme','externalValue','title','year'];
const invalid=detail=>new CollectionsError('collection_invalid',detail);

// Pure. The supplied items in their stored form: closed keys and checked formats, so a mistake is refused before anything is stored.
export function importItems(items){
 if(!Array.isArray(items))throw invalid('items');
 return items.map(item=>{
  if(!item||typeof item!=='object'||Array.isArray(item)||Object.keys(item).some(key=>!ITEM_KEYS.includes(key)))throw invalid('item keys');
  const out={...item};
  if(typeof out.tmdbId==='number')out.tmdbId=String(out.tmdbId);
  if(out.tmdbId!=null&&!TMDB_ID.test(out.tmdbId))throw invalid('tmdbId');
  if(out.filmId!=null&&!(typeof out.filmId==='string'&&out.filmId.startsWith('film:')))throw invalid('filmId');
  if(out.externalScheme!=null&&(!SCHEME.test(out.externalScheme)||SCHEMES_REFUSED.has(out.externalScheme)))throw invalid('externalScheme');
  if(out.year!=null&&!Number.isInteger(out.year))throw invalid('year');
  for(const key of ['externalValue','title'])if(out[key]!=null&&typeof out[key]!=='string')throw invalid(key);
  return out;
 });
}

// Registers the source and stores the items. The same key with the same content answers the stored import; a different content is refused.
export async function startImport(env,{importKey,collectionId,source,items,at}){
 const list=importItems(items);
 await getCollection(env,collectionId);
 return openImport(env,{importKey,collectionId,source:{sourceKey:source?.sourceKey,name:source?.name,url:source?.url},items:list,at});
}

const pairOf=(scheme,value)=>JSON.stringify([scheme,value]);
// What the catalogue already holds for the supplied identities of many items, in set reads: -> [{filmId} | {admit:tmdb} | {outcome,reason}] in item order.
export async function resolveItems(db,items){
 const lists=items.map(item=>[item.tmdb_id&&['tmdb',item.tmdb_id],item.external_scheme&&[item.external_scheme,item.external_value]].filter(Boolean));
 const pairs=[...new Set(lists.flat().map(([scheme,value])=>pairOf(scheme,value)))];
 const claims=pairs.length?await many(db,"SELECT e.scheme,e.value,e.film_id FROM json_each(?) j CROSS JOIN film_external_id e ON e.scheme=json_extract(j.value,'$[0]') AND e.value=json_extract(j.value,'$[1]') WHERE e.trusted=1 AND e.conflicting=0",['['+pairs.join(',')+']']):[];
 // A value claimed by two Films names neither.
 const owners=new Map();
 for(const row of claims){const key=pairOf(row.scheme,row.value);owners.set(key,owners.has(key)?null:row.film_id);}
 const films=await survivorsOf(db,[...new Set([...items.map(item=>item.supplied_film_id),...owners.values()].filter(Boolean))]);
 const found=items.map((item,at)=>{
  const held=[films.get(item.supplied_film_id)],unheld=[];
  for(const [scheme,value] of lists[at]){const film=films.get(owners.get(pairOf(scheme,value)));if(film)held.push(film);else unheld.push([scheme,value]);}
  return {films:[...new Set(held.filter(Boolean))],unheld};
 });
 const checked=[...new Set(found.filter(entry=>entry.films.length===1&&entry.unheld.length).map(entry=>entry.films[0]))];
 const stored=checked.length?await many(db,'SELECT film_id,scheme,value FROM film_external_id WHERE film_id IN (SELECT value FROM json_each(?)) AND trusted=1 AND conflicting=0',[JSON.stringify(checked)]):[];
 return items.map((item,at)=>{
  const {films:[film,second],unheld}=found[at];
  if(second)return {outcome:'unresolved',reason:'identity_mismatch'};
  if(film){
   // A supplied id the Film contradicts is not ignored.
   return unheld.some(([scheme,value])=>stored.some(row=>row.film_id===film&&row.scheme===scheme&&row.value!==value))?{outcome:'unresolved',reason:'identity_mismatch'}:{filmId:film};
  }
  if(item.tmdb_id)return {admit:item.tmdb_id};
  return {outcome:'unresolved',reason:item.supplied_film_id?'film_unknown':item.external_scheme?'external_id_unknown':'no_trusted_identity'};
 });
}

// The shape the shared presented-film policy (documentary, concert) reads.
const presented=(movie,tmdb)=>({title:movie.title,original:movie.original_title,overview:movie.overview,runtime:movie.runtime,year:Number(String(movie.release_date||'').slice(0,4))||null,tmdbId:tmdb,
 genres:(movie.genres||[]).map(genre=>genre.name),genreIds:(movie.genres||[]).map(genre=>genre.id)});

// Verifies the TMDB movie of one item. -> {input} for the bulk admission | {outcome,reason} (ends the item) | {pending:reason}. `readMovie(env,tmdb)` answers the TMDB movie document.
async function admissionOf(env,{importKey,sourceKey},item,readMovie){
 const tmdb=item.tmdb_id;
 // The owner's exclusion holds for an import too. Asked only for a movie no Film holds: an existing Film is resolved before this.
 if(ownerPolicyExcludedTmdb(tmdb)||await excludedTmdbMovie(env,tmdb))return {outcome:'refused',reason:'policy_excluded'};
 let movie;
 try{movie=await readMovie(env,tmdb);}
 catch(error){return error?.message==='TMDB HTTP 404'?{outcome:'refused',reason:'not_a_movie'}:{pending:'source_unavailable'};}
 if(!movie||String(movie.id)!==tmdb)return {pending:'source_unavailable'};
 if(movie.adult===true||presentedFilmPolicy(presented(movie,tmdb)))return {outcome:'refused',reason:'policy_excluded'};
 const title=String(movie.original_title||movie.title||'').trim();
 if(!title)return {outcome:'refused',reason:'title_missing'};
 // Checked before admission: a new Film has no stored year yet.
 const released=Number(String(movie.release_date||'').slice(0,4))||null;
 if(item.year!==null&&released!==null&&Math.abs(Number(item.year)-released)>1)return {outcome:'unresolved',reason:'year_mismatch'};
 const facts={sourceKey,tmdb,importKey,itemKey:item.item_key};
 return {input:{tmdb,proof:{...facts,kind:TMDB_COLLECTIONS_PROOF_KIND,source:'collections_import',canonicalIdentity:'tmdb:'+tmdb,title,proofDigest:await collectionsProofDigest(facts)}}};
}
// The result of one admitted input -> {filmId} | {outcome,reason} | {pending:reason}.
function admitted(out){
 if(out.outcome==='conflict'||out.outcome==='refused')return {outcome:'refused',reason:out.reason||out.outcome};
 if(['admitted','attached','present'].includes(out.outcome)&&out.id)return {filmId:out.id};
 return {pending:out.errorClass||out.reason||out.outcome};
}
const codeOf=error=>typeof error?.code==='string'?error.code:'failed';

// One bounded step over pending items: set reads resolve them, the catalogue's answers are settled together, then the movie documents of the new films are read a few at a time, the verified ones are
// admitted together by the one bulk admission and settled together. A second item naming a movie already taken waits and is resolved again after it, as one item after another would be.
// The random order keeps an item that fails every time from holding back the rest.
// A run of several steps passes `skip` (items that failed temporarily in this run), `gate` (the reason to start nothing more, asked before each item and each admission)
// and `expiresAt`, after which neither an admission nor a write of what was read starts.
export async function runImportStep(env,{importKey},{readMovie,skip,gate,expiresAt}){
 const db=database(env);
 const parent=db&&await one(db,'SELECT import_key,source_key,state FROM collection_import WHERE import_key=?',[importKey]);
 if(!parent)throw new CollectionsError('collection_import_unknown',importKey);
 const step={settled:0,admissionAttempts:0,pendingReasons:{},stoppedBy:null};
 if(parent.state!=='open')return step;
 const rows=await many(db,"SELECT * FROM collection_import_item WHERE import_key=? AND outcome='pending' AND item_key NOT IN (SELECT value FROM json_each(?)) ORDER BY random() LIMIT ?",[importKey,JSON.stringify([...skip??[]]),IMPORT_STEP_ITEMS]);
 step.seen=rows.length;
 const expired=()=>expiresAt!==undefined&&!(Date.now()<=expiresAt);
 const failedItem=(itemKey,code)=>{console.warn(JSON.stringify({event:'collection_import_item_failed',code:code.slice(0,60)}));step.pendingReasons[itemKey]=code;};
 const take=(entries,itemKey,answer)=>{
  if(answer.pending)step.pendingReasons[itemKey]=answer.pending;
  else entries.push(answer.filmId?{itemKey,filmId:answer.filmId}:{itemKey,outcome:answer.outcome,reason:answer.reason});
 };
 const settle=async entries=>{
  if(!entries.length)return;
  try{
   for(const done of await settleImportItems(env,{importKey,entries})){
    if(done.outcome!=='pending'){step.settled++;delete step.pendingReasons[done.itemKey];}
    else if(done.error)failedItem(done.itemKey,done.error);
    else step.pendingReasons[done.itemKey]='film_moved';
   }
  }catch(error){
   const code=codeOf(error);
   if(code==='collection_import_closed'||SYSTEMIC.has(code))step.stoppedBy=code;
   else for(const {itemKey} of entries)failedItem(itemKey,code);
  }
 };
 const admit=async(picked,entries)=>{
  const inputs=[];
  // Each item keeps its own answer or failure.
  await inTmdbGroups(picked,async item=>{
   try{
    const verified=await admissionOf(env,{importKey,sourceKey:parent.source_key},item,readMovie);
    if(verified.input)inputs.push({itemKey:item.item_key,input:verified.input});else take(entries,item.item_key,verified);
   }catch(error){failedItem(item.item_key,codeOf(error));}
  });
  if(expired()){step.stoppedBy='confirmation_expired';entries.length=0;return;}
  if(!inputs.length)return;
  try{
   const done=await admitTmdbMany(env,inputs.map(entry=>entry.input),{deadline:expiresAt});
   for(const {index,...out} of done.results){
    if(out.outcome==='failed')failedItem(inputs[index].itemKey,out.errorClass);
    else take(entries,inputs[index].itemKey,admitted(out));
   }
   const answered=new Set(done.results.map(out=>out.index));
   if(done.stopped){
    if(SYSTEMIC.has(done.stopped.code))step.stoppedBy=done.stopped.code;
    else inputs.forEach(({itemKey},index)=>{if(!answered.has(index))failedItem(itemKey,done.stopped.code);});
   }else if(answered.size<inputs.length)step.stoppedBy='confirmation_expired';
  }catch(error){
   const code=codeOf(error);
   if(SYSTEMIC.has(code))step.stoppedBy=code;else for(const {itemKey} of inputs)failedItem(itemKey,code);
  }
 };
 for(let queue=rows;queue.length&&!step.stoppedBy;){
  const answers=await resolveItems(db,queue);
  const known=[],picked=[],later=[],movies=new Set();
  let ended=null;
  for(const [at,item] of queue.entries()){
   const answer=answers[at];
   if(answer.admit&&movies.has(answer.admit)){later.push(item);continue;}
   if(answer.admit&&step.admissionAttempts>=IMPORT_STEP_ADMISSIONS)continue;
   ended=gate?.(IMPORT_ITEM_QUERIES)??null;
   if(ended)break;
   if(!answer.admit){take(known,item.item_key,answer);continue;}
   ended=gate?.(IMPORT_ADMISSION_QUERIES)??null;
   if(ended)break;
   step.admissionAttempts++;
   movies.add(answer.admit);
   picked.push(item);
  }
  // What was taken is finished, whatever ended the taking; only the confirmation's expiry starts nothing more.
  await settle(known);
  if(picked.length&&!step.stoppedBy){
   const read=[];
   await admit(picked,read);
   await settle(read);
  }
  step.stoppedBy??=ended;
  queue=later;
 }
 if(!step.stoppedBy){
  try{await finishImport(env,{importKey,state:'processed'});}
  catch(error){if(!['collection_import_pending','collection_import_closed'].includes(error?.code))throw error;}
 }
 return step;
}

// Steps of the same import until nothing is left to try or a bound is reached. Every step settles an item or adds it to `skip`, so the loop ends.
// Concurrent runs are safe as single steps are: items are settled only while pending and admission is one per identity. Nothing starts after `expiresAt`.
// The run wakes the enrichment drain once, after its last write; a single step (/api/collections) wakes per write.
export async function runImportRun(env,{importKey},options){
 return withOneWake(env,scoped=>importRun(scoped,{importKey},options));
}
async function importRun(env,{importKey},{readMovie,expiresAt,queryBudget=env.COLLECTIONS_RUN_QUERY_BUDGET??IMPORT_RUN_QUERY_BUDGET,timeBudget=env.COLLECTIONS_RUN_TIME_BUDGET_MS??IMPORT_RUN_TIME_BUDGET_MS}){
 const budget=callBudget({queries:queryBudget,ms:timeBudget}),skip=new Set(),reasons={};
 const gate=cost=>!(Date.now()<=expiresAt)?'confirmation_expired':budget.take(cost)?null:'call_budget';
 const run={steps:0,settled:0,admissionAttempts:0,temporary:0,pendingReasons:{},stoppedBy:null};
 let barren=0;
 while(!run.stoppedBy){
  const step=await runImportStep(env,{importKey},{readMovie,skip,gate,expiresAt});
  run.steps++;run.settled+=step.settled;run.admissionAttempts+=step.admissionAttempts;run.stoppedBy=step.stoppedBy;
  const failed=Object.entries(step.pendingReasons);
  for(const [itemKey,reason] of failed){skip.add(itemKey);reasons[itemKey]=reason;}
  barren=step.settled?0:barren+failed.length;
  if(!run.stoppedBy&&barren>=IMPORT_RUN_BARREN_LIMIT)run.stoppedBy='temporary_failures';
  if(!step.seen)break;
 }
 if(!run.stoppedBy&&skip.size)run.stoppedBy='temporary_failures';
 run.temporary=skip.size;
 run.pendingReasons=Object.fromEntries(Object.entries(reasons).slice(0,REASONS_SHOWN));
 return run;
}

// AIR-1264: the owner's match of a waiting item with a Film (`filmId`) or a TMDB movie (`tmdbId`). It runs as a one-item import of the same source into the same collection, so the
// recommendation, the admission proof (ADR 0321 decision 6) and the outcome rules are the import's own; the waiting item then takes that result. Its key starts with MATCH_KEY.
export const MATCH_KEY='match:';
const MATCHED=new Set(['added','already_member','excluded_local','excluded_global','hidden_removed']);
export async function matchImportItem(env,{importKey,itemKey,filmId,tmdbId},{readMovie}){
 if((filmId==null)===(tmdbId==null))throw invalid('filmId or tmdbId');
 const item=await readImportItem(env,{importKey,itemKey});
 const answer=(changed,more)=>({changed,collectionId:item.collectionId,...more});
 // Already answered (a repeated call, or another tab): nothing is done again.
 if(!item.waiting)return answer(false,{answered:true,outcome:item.outcome,filmId:item.filmId,reason:item.reason});
 const key=MATCH_KEY+crypto.randomUUID();
 await startImport(env,{importKey:key,collectionId:item.collectionId,source:item.source,items:[{itemKey,...(filmId==null?{tmdbId}:{filmId}),...(item.title===null?{}:{title:item.title})}]});
 let step,result;
 try{step=await runImportStep(env,{importKey:key},{readMovie});}
 finally{
  result=await readImportItem(env,{importKey:key,itemKey});
  // A temporary failure leaves no open import behind: the owner answers again.
  if(result.outcome==='pending')await finishImport(env,{importKey:key,state:'closed'});
 }
 if(!MATCHED.has(result.outcome))return answer(false,{outcome:result.outcome,filmId:null,reason:result.reason??step.pendingReasons[itemKey]??step.stoppedBy});
 await answerImportItem(env,{importKey,itemKey,ended:result});
 return answer(true,{outcome:result.outcome,filmId:result.filmId});
}
// «Не фильм»: the waiting item leaves the queue for good.
export async function dismissImportItem(env,{importKey,itemKey}){
 const item=await readImportItem(env,{importKey,itemKey});
 const changed=item.waiting&&await answerImportItem(env,{importKey,itemKey})>0;
 return {changed,collectionId:item.collectionId,...(changed?{}:{answered:true})};
}

// Films this import admitted, from the claim provenance its admissions wrote: the same answer after any retry.
const ADMITTED_SQL="SELECT COUNT(DISTINCT i.film_id) AS n FROM collection_import_item i JOIN film_external_id e ON e.film_id=i.film_id AND e.scheme='tmdb'"
 +" WHERE i.import_key=? AND json_extract(e.provenance_json,'$.source')='collections_import' AND json_extract(e.provenance_json,'$.importKey')=i.import_key";
// The stored import with its counts, one page of items, the newly admitted count and the size of the collection. `before` is the current size without the members this import added. Writes nothing.
export async function importReport(env,{importKey,outcome,after,limit}){
 const stored=await readImport(env,{importKey,outcome,after,limit});
 const db=database(env),collectionId=stored.import.collectionId;
 const members=new Set((await readActiveMembers(env,[collectionId])).get(collectionId).map(member=>member.filmId));
 const added=await many(db,"SELECT DISTINCT film_id FROM collection_import_item WHERE import_key=? AND outcome='added'",[importKey]);
 return {...stored,newlyAdmittedFilms:Number((await one(db,ADMITTED_SQL,[importKey]))?.n)||0,size:{before:members.size-added.filter(row=>members.has(row.film_id)).length,after:members.size}};
}
