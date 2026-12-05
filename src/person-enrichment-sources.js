// AIR-756 (ADR 0236 section 5). Person-scoped lookup by PROVEN keys only: TMDB person translations / also_known_as (key tmdb_person) and Wikidata ru label and aliases (key wikidata). A name search never identifies a Person.
// DORMANT: nothing in the Worker imports this module. Fetchers take an injected `fetchImpl`; nothing runs on GET; a transport failure is never reported as an absence.
import {clean,hasCyrillic} from './person-enrichment-plan.js';

export const TMDB_BASE='https://api.themoviedb.org/3/person/';
export const WIKIDATA_BASE='https://www.wikidata.org/wiki/Special:EntityData/';
const QID=/^Q[1-9][0-9]{0,12}$/;
const TMDB_ID=/^[1-9][0-9]{0,11}$/;

// Parse -> {status:'found'|'absent', candidates:[{value,source,kind}], externalIds:{wikidata?,imdb_nm?}, original}. Malformed input is `malformed`, never `absent`.
export function parseTmdbPerson(body){
 if(!body||typeof body!=='object'||Array.isArray(body))return {status:'malformed',candidates:[],externalIds:{},original:null};
 const candidates=[];
 const original=clean(body.name)||null;
 if(original)candidates.push({value:original,source:'tmdb',kind:'original'});
 const translations=Array.isArray(body.translations?.translations)?body.translations.translations:[];
 for(const item of translations){
  if(item?.iso_639_1!=='ru')continue;
  const value=clean(item?.data?.name);
  if(value)candidates.push({value,source:'tmdb',kind:'ru_translation'});
 }
 const aka=Array.isArray(body.also_known_as)?body.also_known_as:[];
 for(const name of aka){const value=clean(name);if(value)candidates.push({value,source:'tmdb',kind:hasCyrillic(value)?'alias':'alias'});}
 const externalIds={};
 const wikidata=clean(body.external_ids?.wikidata_id);
 if(QID.test(wikidata))externalIds.wikidata=wikidata;
 const imdb=clean(body.external_ids?.imdb_id);
 if(/^nm[0-9]{5,12}$/.test(imdb))externalIds.imdb_nm=imdb;
 return {status:candidates.length?'found':'absent',candidates,externalIds,original};
}
export function parseWikidataEntity(body,qid){
 if(!QID.test(String(qid)))return {status:'malformed',candidates:[],original:null};
 const entity=body?.entities?.[qid];
 if(!entity||typeof entity!=='object')return {status:'malformed',candidates:[],original:null};
 const candidates=[];
 const ru=clean(entity.labels?.ru?.value);
 if(ru)candidates.push({value:ru,source:'wikidata',kind:'ru_label'});
 const aliases=Array.isArray(entity.aliases?.ru)?entity.aliases.ru:[];
 for(const alias of aliases){const value=clean(alias?.value);if(value&&value!==ru)candidates.push({value,source:'wikidata',kind:'alias'});}
 const en=clean(entity.labels?.en?.value);
 if(en)candidates.push({value:en,source:'wikidata',kind:'original'});
 return {status:candidates.some(c=>c.kind!=='original')?'found':'absent',candidates,original:en||null};
}
// A failed transport or an HTTP error is `failed` (retry), a 404 on a proven key is `absent` (a proven absence is not a failure).
export async function lookup({source,key,fetchImpl,signal}){
 const url=source==='tmdb'?(TMDB_ID.test(String(key))?TMDB_BASE+key+'?append_to_response=translations,external_ids&language=ru-RU':null):source==='wikidata'?(QID.test(String(key))?WIKIDATA_BASE+key+'.json':null):null;
 if(!url)return {status:'malformed',reason:'bad_key',candidates:[]};
 let response;
 try{response=await fetchImpl(url,{signal,headers:{accept:'application/json'}});}catch(error){return {status:'failed',reason:'transport',candidates:[],detail:String(error?.name||'error')};}
 if(response.status===404)return {status:'absent',reason:'not_found',candidates:[]};
 if(response.status===429||response.status>=500)return {status:'failed',reason:'http_'+response.status,candidates:[]};
 if(!response.ok)return {status:'failed',reason:'http_'+response.status,candidates:[]};
 let body;
 try{body=await response.json();}catch{return {status:'failed',reason:'bad_json',candidates:[]};}
 return source==='tmdb'?{...parseTmdbPerson(body),reason:null}:{...parseWikidataEntity(body,key),reason:null};
}
