// ADR 0321 decision 7 (AIR-1260): the one command layer of /api/collections and the collection_* MCP tools and admin actions. Writes go to the one domain writer; reads write nothing.
import {database,one} from './film-person-authority.js';
import {readCollectionLimits} from './owner-settings.js';
import {CollectionsError,collectionIdAt,readNumbers,addManual,applyMembers,planMembers,createCollection,deleteCollection,excludeGlobal,excludeLocal,finishImport,moveExclusion,readImportItem,readExclusions,readFilmMemberships,readImportList,readStanding,readSources,renameCollection,restoreGlobal,restoreLocal} from './collections-store.js';
import {listCollections,readCollection,readSelection,titlesOf} from './collections-read.js';
import {dismissImportItem,importReport,matchImportItem,runImportRun,runImportStep,startImport} from './collections-import.js';
import {evaluateCollection,evaluateForFilms} from './collection-evaluator.js';
import {filmsByTmdb,readExclusionPage,readUnsettled} from './collections-admin.js';
import {MEMBER_FILTERS,PREDICTION_PRESETS,PROGRESS_FILTERS,RATING_FILTERS} from './domain/collections.js';

const STATUS={collection_invalid:400,collection_unknown:404,collection_film_unknown:404,collection_source_unknown:404,collection_import_unknown:404,collection_import_item_unknown:404,
 collection_conflict:409,collection_import_conflict:409,collection_import_closed:409,collection_import_pending:409,collection_write_conflict:409,collections_filter_unavailable:409,collections_too_large:413,collections_unavailable:503};
// What a run of several steps leaves: the pending count and, while the import is open, what to do next.
const NEXT={call_budget:'Call admin_execute step "run" again with the same confirmation.',temporary_failures:'Temporary failures: call "run" again later.',
 confirmation_expired:'Confirm again with the same importKey and items.'};
function remainingOf(report,stoppedBy){
 const remaining=report.counts.pending||0;
 return {remaining,...(report.import.state==='open'?{next:NEXT[stoppedBy]??(stoppedBy?'Stopped by '+stoppedBy+': call "run" again when that has ended.':NEXT.call_budget)}:{})};
}
// -> {status,body}. A failure that is not a typed Collections refusal is unavailable storage, never an empty answer.
export async function collectionAnswer(work){
 try{return {status:200,body:await work()};}
 catch(error){
  const code=error instanceof CollectionsError?error.code:'collections_unavailable';
  if(!(error instanceof CollectionsError))console.error(JSON.stringify({event:'collections_failed',code:String(error?.code||error?.name||'error').slice(0,60)}));
  return {status:STATUS[code]??503,body:{error:code,...(error instanceof CollectionsError?{message:error.message,...(error.filmIds?{filmIds:error.filmIds}:{})}:{})}};
 }
}

// The filters of a query or of tool arguments, typed by their name. An unknown value is passed on and refused by the read model.
const CHOICES={prediction:value=>PREDICTION_PRESETS.includes(value),rating:value=>Object.hasOwn(RATING_FILTERS,value),genre:value=>value.length>0&&value.length<=60,country:value=>/^[A-Z]{2}$/.test(value)};
const BOOLEAN=new Set(['completed','overHalf','watched','rated','manual','watchlist','started','anticipated','lastChance','rare']),NUMBER=new Set(['remainingPercentBelow','remainingCountBelow','year','yearFrom','yearTo']);
// Several values of one filter: a repeated query key, or an array of a tool.
const LIST=new Set(['genre','country']),LIST_MAX=60;
export function collectionFilters(source,names){
 const out={};
 for(const name of names){
  const value=source[name];
  if(value===undefined||value===null)continue;
  if(BOOLEAN.has(name)){if(![true,false,'true','false'].includes(value))throw new CollectionsError('collection_invalid','filter '+name);out[name]=value===true||value==='true';}
  else if(NUMBER.has(name)){if(!/^\d{1,9}$/.test(String(value)))throw new CollectionsError('collection_invalid','filter '+name);out[name]=Number(value);}
  else if(LIST.has(name)&&Array.isArray(value)){if(!value.length||value.length>LIST_MAX||value.some(item=>typeof item!=='string'||!CHOICES[name](item)))throw new CollectionsError('collection_invalid','filter '+name);out[name]=[...new Set(value)];}
  else{out[name]=String(value);if(Object.hasOwn(CHOICES,name)&&!CHOICES[name](out[name]))throw new CollectionsError('collection_invalid','filter '+name);}
 }
 return out;
}
export const OVERVIEW_FILTERS=[...Object.keys(PROGRESS_FILTERS),'programme','watchlist','release'];
export const PAGE_FILTERS=Object.keys(MEMBER_FILTERS);
const numberOr=(value,fallback)=>value===undefined||value===null?fallback:/^\d{1,9}$/.test(String(value))?Number(value):NaN;
const sortOf=source=>({...(source.sort?{sort:String(source.sort)}:{}),...(source.direction?{direction:String(source.direction)}:{})});

export const readOverview=(env,source={},deps={})=>listCollections(env,{filters:collectionFilters(source,OVERVIEW_FILTERS),...sortOf(source)},deps);
export async function readOne(env,source,deps={}){
 // `genres` and `countries` are the list forms of a tool.
 const named={...source,genre:source.genres??source.genre,country:source.countries??source.country};
 const page=await readCollection(env,{id:source.id,filters:collectionFilters(named,PAGE_FILTERS),...sortOf(source),offset:numberOr(source.offset,0),limit:numberOr(source.limit,50)},deps);
 const imports=await readImportList(env,{collectionId:source.id});
 return {...page,collectionSources:await readSources(env,{collectionId:source.id}),imports:imports.items,moreImports:imports.more};
}
export const readLimits=env=>readCollectionLimits(env);
export {collectionIdAt,readNumbers};
// The canonical display titles of a set of Films, in bounded chunks.
export const titles=(env,filmIds)=>titlesOf(env,filmIds);
// AIR-1263: the Film page's memberships and the main page's collection filter.
export const readFilm=(env,{filmId}={})=>readFilmMemberships(env,{filmId});
export const readSelected=(env,{collectionIds,facet}={})=>readSelection(env,{collectionIds,facet});
export const readStandingOf=(env,{collectionId,filmIds}={})=>readStanding(env,{collectionId,filmIds});
export const readExcluded=(env,{collectionId}={})=>readExclusions(env,{collectionId:collectionId||undefined});
// The Admin section «Списки» (AIR-1264).
export const readBoard=(env,{q,offset,limit}={})=>readExclusionPage(env,{q,offset:numberOr(offset,0),limit:numberOr(limit,undefined)});
export const readOpenItems=(env,{q,offset,limit}={})=>readUnsettled(env,{q,offset:numberOr(offset,0),limit:numberOr(limit,undefined)});
export const readOpenItem=(env,{importKey,itemKey}={})=>readImportItem(env,{importKey,itemKey});
export const readTmdbFilms=(env,ids)=>filmsByTmdb(env,ids);
export const readImportReport=(env,{importKey,outcome,after,limit}={})=>importReport(env,{importKey,outcome:outcome||undefined,after:after||'',limit:numberOr(limit,100)});

// The owner's commands. `ctx` is {origin:'site'|'mcp', readMovie}. Every command is a set-state or keyed by an id, so a repeated call repeats nothing.
const COMMANDS={
 create:{keys:['id','name'],run:(env,{id,name})=>createCollection(env,{id,name})},
 rename:{keys:['collectionId','name'],run:(env,{collectionId,name})=>renameCollection(env,{id:collectionId,name})},
 delete:{keys:['collectionId'],run:(env,{collectionId})=>deleteCollection(env,{id:collectionId})},
 add:{keys:['collectionId','filmId'],run:(env,{collectionId,filmId},{origin})=>addManual(env,{collectionId,filmId,origin})},
 exclude:{keys:['collectionId','filmId'],run:(env,{collectionId,filmId},{origin})=>excludeLocal(env,{collectionId,filmId,origin})},
 restore:{keys:['collectionId','filmId'],run:(env,{collectionId,filmId})=>restoreLocal(env,{collectionId,filmId})},
 exclude_global:{keys:['filmId'],run:(env,{filmId},{origin})=>excludeGlobal(env,{filmId,origin})},
 restore_global:{keys:['filmId'],run:(env,{filmId})=>restoreGlobal(env,{filmId})},
 batch:{keys:['change','collectionId','filmIds'],run:async(env,{change,collectionId,filmIds},{origin})=>applyMembers(env,await planMembers(env,{change,collectionId,filmIds}),{origin})},
 exclusion_scope:{keys:['collectionId','filmId','scope'],run:(env,{collectionId,filmId,scope},{origin})=>moveExclusion(env,{collectionId,filmId,scope,origin})},
 match:{keys:['importKey','itemKey','filmId','tmdbId'],run:(env,{importKey,itemKey,filmId,tmdbId},{readMovie})=>matchImportItem(env,{importKey,itemKey,filmId,tmdbId},{readMovie})},
 dismiss:{keys:['importKey','itemKey'],run:(env,{importKey,itemKey})=>dismissImportItem(env,{importKey,itemKey})},
 import:{keys:['importKey','collectionId','source','items'],async run(env,{importKey,collectionId,source,items},{readMovie,runUntil}){
  const opened=await startImport(env,{importKey,collectionId,source,items});
  // `runUntil` (server context, never a command key): the end of the owner's confirmation. With it one call takes several steps, without it one.
  const step=runUntil===undefined?await runImportStep(env,{importKey},{readMovie}):await runImportRun(env,{importKey},{readMovie,expiresAt:runUntil});
  delete step.seen;
  const report=await importReport(env,{importKey,limit:200});
  return {changed:opened.changed||step.settled>0,step,...report,...(runUntil===undefined?{}:remainingOf(report,step.stoppedBy))};
 }},
 import_close:{keys:['importKey'],async run(env,{importKey}){
  const out=await finishImport(env,{importKey,state:'closed'});
  return {...out,...await importReport(env,{importKey,limit:200})};
 }},
};
// AIR-1324: the MCP batch action reads its plan once and writes exactly that plan.
export const planBatch=(env,{change,collectionId,filmIds})=>planMembers(env,{change,collectionId,filmIds});
export async function applyBatch(env,plan,ctx){
 const out=await applyMembers(env,plan,ctx);
 await evaluateAfter(env,{action:'batch',collectionId:out.collectionId??undefined},out);
 return out;
}
export async function runCollectionCommand(env,command,ctx){
 const spec=command&&typeof command==='object'&&Object.hasOwn(COMMANDS,command.action)?COMMANDS[command.action]:null;
 if(!spec||Object.keys(command).some(key=>key!=='action'&&!spec.keys.includes(key)))throw new CollectionsError('collection_invalid','command');
 const out=await spec.run(env,command,ctx);
 await evaluateAfter(env,command,out);
 return out;
}
// ADR 0321 decision 8: a best-effort evaluation after the write; the hourly tick repairs a miss. A deleted collection has nothing to evaluate.
async function evaluateAfter(env,{action,collectionId},out){
 if(action==='delete')return;
 if(action==='exclude_global'||action==='restore_global'||action==='exclusion_scope')return evaluateForFilms(env,[out.filmId]);
 // Once per batch, after the final composition: a global one over the collections that hold one of its Films.
 if(action==='batch'&&out.collectionId===null)return evaluateForFilms(env,out.changedFilmIds);
 const id=collectionId??out.import?.collectionId??out.collection?.id??out.collectionId;
 if(id)await evaluateCollection(env,id);
}
// The state an MCP confirmation is bound to: the stored facts the chosen command would change.
export async function collectionState(env,{collectionId,filmId,importKey}){
 const db=database(env);
 if(!db)throw new CollectionsError('collections_unavailable');
 const collection=collectionId?await one(db,'SELECT id,name,updated_at FROM collection WHERE id=?',[collectionId]):null;
 const film=filmId?(await one(db,'SELECT to_film_id FROM film_redirect WHERE from_id=?',[filmId]))?.to_film_id??filmId:null;
 const local=film&&collectionId?await one(db,'SELECT 1 AS hit FROM collection_exclusion WHERE collection_id=? AND film_id=?',[collectionId,film]):null;
 const manual=film&&collectionId?await one(db,'SELECT 1 AS hit FROM collection_manual_addition WHERE collection_id=? AND film_id=?',[collectionId,film]):null;
 const global=film?await one(db,'SELECT 1 AS hit FROM collection_global_exclusion WHERE film_id=?',[film]):null;
 const listed=importKey?await one(db,'SELECT state,collection_id,source_key FROM collection_import WHERE import_key=?',[importKey]):null;
 return {collection:collection?{name:collection.name,updatedAt:collection.updated_at}:null,filmId:film,excluded:!!local,manual:!!manual,excludedGlobal:!!global,import:listed?{state:listed.state,collectionId:listed.collection_id,sourceKey:listed.source_key}:null};
}
