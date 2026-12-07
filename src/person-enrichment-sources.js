// AIR-756 (ADR 0236 section 5). Person-scoped lookup by PROVEN keys only: TMDB person translations / also_known_as (key tmdb_person) and Wikidata ru label and aliases (key wikidata). A name search never identifies a Person.
// Inert while the `person` scope row is off: the drain's Person lane is its only caller. Fetchers take an injected `fetchImpl`; nothing runs on GET; a transport failure is never reported as an absence.
import {clean,causeDigest} from './person-enrichment-plan.js';

export const TMDB_BASE='https://api.themoviedb.org/3/person/';
export const WIKIDATA_BASE='https://www.wikidata.org/wiki/Special:EntityData/';
const QID=/^Q[1-9][0-9]{0,12}$/;
const TMDB_ID=/^[1-9][0-9]{0,11}$/;

// Parse -> {status:'found'|'absent'|'unverified', candidates, externalIds, original, proof}. A response is accepted ONLY when it proves the entity that was asked for (TMDB: body.id equals the requested key; Wikidata: the
// entity keyed by the requested Q id, and its own id when present). A 200 with another id, an empty object or any other shape is `unverified` (a data problem, never an absence); `absent` needs a verified entity with nothing to offer.
// Candidates are typed by what they are: the TMDB original `name` (kind original), the ru translation (ru_translation), the also_known_as entries (aka), the Wikidata ru label (ru_label), its ru aliases (alias) and en label (original).
export function parseTmdbPerson(body,expectedId){
 const none=reason=>({status:'unverified',reason,candidates:[],externalIds:{},original:null,proof:null});
 if(!body||typeof body!=='object'||Array.isArray(body))return none('not_object');
 if(!TMDB_ID.test(String(expectedId)))return none('bad_key');
 if(String(body.id)!==String(expectedId))return none('id_mismatch');
 // a TMDB person always carries its original `name`; a body without one proves nothing about the entity (malformed, never an absence)
 const original=clean(typeof body.name==='string'?body.name:'')||null;
 if(!original)return none('malformed_entity');
 const candidates=[{value:original,source:'tmdb',kind:'original'}];
 const translations=Array.isArray(body.translations?.translations)?body.translations.translations:[];
 for(const item of translations){
  if(item?.iso_639_1!=='ru')continue;
  const value=clean(item?.data?.name);
  if(value)candidates.push({value,source:'tmdb',kind:'ru_translation'});
 }
 const aka=Array.isArray(body.also_known_as)?body.also_known_as:[];
 for(const name of aka){const value=clean(name);if(value)candidates.push({value,source:'tmdb',kind:'aka'});}
 const externalIds={};
 const wikidata=clean(body.external_ids?.wikidata_id);
 if(QID.test(wikidata))externalIds.wikidata=wikidata;
 const imdb=clean(body.external_ids?.imdb_id);
 if(/^nm[0-9]{5,12}$/.test(imdb))externalIds.imdb_nm=imdb;
 // a verified entity with an original name always offers something to keep (an original-only result is `found` with a gap, not an absence); `absent` comes only from a genuine 404
 return {status:'found',reason:null,candidates,externalIds,original,proof:{source:'tmdb',key:String(expectedId),entityId:String(body.id),language:'ru',type:'person'}};
}
export function parseWikidataEntity(body,qid){
 const none=reason=>({status:'unverified',reason,candidates:[],original:null,proof:null});
 if(!QID.test(String(qid)))return none('bad_key');
 const entity=body?.entities?.[qid];
 if(!entity||typeof entity!=='object')return none('entity_missing');
 if(entity.id!==undefined&&entity.id!==qid)return none('id_mismatch');
 // Wikidata marks a nonexistent entity with `missing`: a genuine missing response for a proven key (no entity was parsed, so no entity proof is claimed)
 if(entity.missing!==undefined)return {status:'absent',reason:'entity_missing',candidates:[],original:null,proof:null};
 // a real entity carries a `labels` object (possibly empty); anything else is a malformed shape, never an absence
 if(!entity.labels||typeof entity.labels!=='object'||Array.isArray(entity.labels))return none('malformed_entity');
 const candidates=[];
 const ru=clean(entity.labels?.ru?.value);
 if(ru)candidates.push({value:ru,source:'wikidata',kind:'ru_label'});
 const aliases=Array.isArray(entity.aliases?.ru)?entity.aliases.ru:[];
 for(const alias of aliases){const value=clean(alias?.value);if(value&&value!==ru)candidates.push({value,source:'wikidata',kind:'alias'});}
 const en=clean(entity.labels?.en?.value);
 if(en)candidates.push({value:en,source:'wikidata',kind:'original'});
 // valid empty entity (labels:{}): verified, nothing to keep. Any label, alias or original is kept even without a Russian name.
 return {status:candidates.length?'found':'absent',reason:candidates.length?null:'no_names',candidates,original:en||null,proof:{source:'wikidata',key:qid,entityId:qid,language:'ru',type:'entity'}};
}
// A failed transport or an HTTP error is `failed` (retry), a 404 on a proven key is `absent` (a proven absence is not a failure).
// PRODUCTION SHAPE (AIR-756 review): the TMDB request carries the read-access Bearer token exactly like the Film fetcher (`env.TMDB_API_READ_ACCESS_TOKEN`), the Wikidata request the identifying User-Agent of the other Wikidata readers,
// and BOTH go through the drain's shared upstream cooldown coordinator (`coordinator.fetch`, the provider scopes `tmdb` and `wikidata`; a cooldown skip is `cooldown`, a wait that costs no failure) under a request timeout. No new client.
export const TIMEOUT_MS=Object.freeze({tmdb:12000,wikidata:15000});
export const WIKIDATA_USER_AGENT='WatchlistAirtime/1.0 (personal film programme)';
export async function lookup({source,key,fetchImpl,coordinator=null,token='',timeoutMs=TIMEOUT_MS[source]}){
 const url=source==='tmdb'?(TMDB_ID.test(String(key))?TMDB_BASE+key+'?append_to_response=translations,external_ids&language=ru-RU':null):source==='wikidata'?(QID.test(String(key))?WIKIDATA_BASE+key+'.json':null):null;
 if(!url)return {status:'unverified',reason:'bad_key',candidates:[]};
 const headers=source==='tmdb'?{accept:'application/json',...(token?{authorization:'Bearer '+token}:{})}:{accept:'application/json','user-agent':WIKIDATA_USER_AGENT};
 const controller=new AbortController();
 const timer=setTimeout(()=>controller.abort(),timeoutMs);
 let response;
 try{
  const init={headers,signal:controller.signal};
  // the Special:EntityData host (www.wikidata.org) is not in the coordinator's host table (only the SPARQL host is): the scope is stated explicitly, and it is the same `wikidata` scope
  response=await (coordinator?coordinator.fetch(fetchImpl,url,init,{scope:source}):fetchImpl(url,init));
 }catch(error){
  if(error?.code==='upstream_cooldown')return {status:'cooldown',reason:'upstream_cooldown',candidates:[],until:error.until??null};
  return {status:'failed',reason:'transport',candidates:[],detail:String(error?.name||'error')};
 }finally{clearTimeout(timer);}
 if(response.status===404)return {status:'absent',reason:'not_found',candidates:[]};
 if(response.status===429||response.status>=500)return {status:'failed',reason:'http_'+response.status,candidates:[]};
 if(!response.ok)return {status:'failed',reason:'http_'+response.status,candidates:[]};
 let body;
 try{body=await response.json();}catch{return {status:'failed',reason:'bad_json',candidates:[]};}
 const parsed=source==='tmdb'?parseTmdbPerson(body,key):parseWikidataEntity(body,key);
 if(parsed.status==='unverified'||!parsed.proof)return parsed;
 // the response-bound proof carries the digest of what was read, so a writer can prove the exact input
 return {...parsed,proof:{...parsed.proof,responseDigest:await causeDigest(body)}};
}
