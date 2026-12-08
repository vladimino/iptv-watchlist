// AIR-756 (ADR 0236 section 5) / AIR-757 (section 8). Person-scoped lookup by PROVEN keys only: TMDB person translations / also_known_as (key tmdb_person) and Wikidata ru label and aliases (key wikidata). A name search never identifies a Person.
// The portrait part (AIR-757) reuses the same identity proof: TMDB `profile_path` from the proven tmdb_person entity, then Wikidata P18 resolved through Wikimedia Commons with machine-readable license/attribution captured from the Commons API.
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

// ---- AIR-757 (ADR 0236 section 8): the portrait lookup, TMDB profile_path first, then Wikidata P18 through Commons ----
// The same discipline as the name lookup: a response counts only when it proves the entity that was asked for (TMDB body.id equals the key; the Wikidata entity is keyed by the requested Q id and carries the
// P18 claim). Terms verified against the providers' current official documentation at implementation: TMDB images are used under the TMDB API Terms of Use with TMDB attribution (the same terms as the Film
// poster; the reference is built exactly like a Film poster URL and no image is copied), and Commons license/attribution are read from the machine-readable `imageinfo` `extmetadata` of the Commons API
// (`LicenseShortName` is the reliable field; the aggregated `License` field is a MediaViewer guess and is not used).
export const PORTRAIT_BASE='https://image.tmdb.org/t/p/w500';
export const COMMONS_API='https://commons.wikimedia.org/w/api.php';
export const TMDB_PORTRAIT_LICENSE='TMDB API Terms of Use';
export const TMDB_PORTRAIT_LICENSE_URL='https://www.themoviedb.org/api-terms-of-use';
export const TMDB_PORTRAIT_ATTRIBUTION='TMDB';
const PROFILE_PATH=/^\/[A-Za-z0-9._-]+$/;
const blankPortrait=reason=>({status:'unverified',reason,reference:null,sourceFile:null,license:null,licenseUrl:null,attribution:null,proof:null});

// Parse -> {status:'present'|'absent'|'unverified', reference, sourceFile, license, licenseUrl, attribution, proof}. A present answer needs a well-formed profile_path on the proven entity; an explicit
// null profile_path is the source's "no image" (absent); a missing key or a malformed value is `unverified`, never an absence (the selectPoster discipline of the Film side).
export function parseTmdbPortrait(body,expectedId){
 const none=reason=>blankPortrait(reason);
 if(!body||typeof body!=='object'||Array.isArray(body))return none('not_object');
 if(!TMDB_ID.test(String(expectedId)))return none('bad_key');
 if(String(body.id)!==String(expectedId))return none('id_mismatch');
 const proof={source:'tmdb',key:String(expectedId),entityId:String(body.id),type:'portrait'};
 if(!Object.prototype.hasOwnProperty.call(body,'profile_path'))return none('malformed_entity');
 if(body.profile_path===null)return {status:'absent',reason:'no_profile_path',reference:null,sourceFile:null,license:null,licenseUrl:null,attribution:null,proof};
 if(typeof body.profile_path!=='string'||!PROFILE_PATH.test(body.profile_path))return none('malformed_profile_path');
 return {status:'present',reason:null,reference:PORTRAIT_BASE+body.profile_path,sourceFile:body.profile_path,license:TMDB_PORTRAIT_LICENSE,licenseUrl:TMDB_PORTRAIT_LICENSE_URL,attribution:TMDB_PORTRAIT_ATTRIBUTION,proof};
}

// Parse -> {status:'candidate'|'absent'|'unverified', fileName, proof}. Selection is by CLAIM RANK, never array position: `preferred` claims first, then `normal`; `deprecated` claims are never candidates (a
// deprecated-only P18 is no current claim -> `absent`). Among the eligible ranks the first well-formed string datavalue wins; claims that exist but are all malformed are `unverified`, never an absence. A
// `missing` entity is `absent` with a request-bound proof (the requested key, no entity proof), exactly as the name parser keeps its key inventory.
export function parseWikidataP18(body,qid){
 const none=reason=>({status:'unverified',reason,fileName:null,proof:null});
 if(!QID.test(String(qid)))return none('bad_key');
 const entity=body?.entities?.[qid];
 if(!entity||typeof entity!=='object')return none('entity_missing');
 if(entity.id!==undefined&&entity.id!==qid)return none('id_mismatch');
 if(entity.missing!==undefined)return {status:'absent',reason:'entity_missing',fileName:null,proof:{source:'wikidata',key:qid,entityId:null,type:'portrait',requestBound:true}};
 if(!entity.claims||typeof entity.claims!=='object'||Array.isArray(entity.claims))return none('malformed_entity');
 const proof={source:'wikidata',key:qid,entityId:qid,type:'portrait'};
 const claims=entity.claims.P18;
 if(claims===undefined)return {status:'absent',reason:'no_p18',fileName:null,proof};
 if(!Array.isArray(claims))return none('malformed_claims');
 const rankOf=claim=>claim?.rank==='preferred'?0:claim?.rank==='normal'||claim?.rank===undefined?1:-1;
 const eligible=claims.map((claim,index)=>({claim,index,rank:rankOf(claim)})).filter(item=>item.rank>=0).sort((a,b)=>a.rank-b.rank||a.index-b.index);
 if(!claims.length||!eligible.length)return {status:'absent',reason:'no_p18',fileName:null,proof};
 for(const {claim} of eligible){
  const datavalue=claim?.mainsnak?.datavalue;
  if(datavalue&&datavalue.type==='string'&&typeof datavalue.value==='string'&&datavalue.value.trim()&&datavalue.value.length<=300)return {status:'candidate',reason:null,fileName:datavalue.value.trim(),proof};
 }
 return none('malformed_claims');
}

// The machine-readable Commons license verdict from the extmetadata `LicenseShortName` (Extension:CommonsMetadata). The match is PRECISE, never a prefix guess: only the exact supported families pass -
// CC0 1.0 (with or without its long dedication suffix), the exact `Public domain`, and CC BY / CC BY-SA at a real version (1.0-4.0) with the optional `Unported` or two-letter jurisdiction suffix Commons
// actually emits. Anything else - NC/ND variants, unknown suffixes, GFDL, unknown text - is unsupported and the candidate is stored `unusable`. CC BY/CC BY-SA additionally require BOTH captured attribution
// and a usable https license link (validated in the parser); CC0/public domain require neither.
export function commonsLicense(shortName){
 const name=clean(typeof shortName==='string'?shortName:'');
 if(/^CC0 1\.0(?: Universal \(CC0 1\.0\) Public Domain Dedication)?$/.test(name))return {acceptable:true,requiresAttribution:false,requiresLink:false,family:'cc0',shortName:name};
 if(name==='Public domain')return {acceptable:true,requiresAttribution:false,requiresLink:false,family:'public-domain',shortName:name};
 const bysa=/^CC BY-SA ([1-4]\.[0-9])(?: Unported| [a-z]{2})?$/.exec(name);
 if(bysa)return {acceptable:true,requiresAttribution:true,requiresLink:true,family:'cc-by-sa',version:bysa[1],shortName:name};
 const by=/^CC BY ([1-4]\.[0-9])(?: Unported| [a-z]{2})?$/.exec(name);
 if(by)return {acceptable:true,requiresAttribution:true,requiresLink:true,family:'cc-by',version:by[1],shortName:name};
 return {acceptable:false,requiresAttribution:false,requiresLink:false,family:null,shortName:name||null};
}
const plainText=value=>{const text=clean(String(value??'').replace(/<[^>]*>/g,' ').replace(/&amp;/g,'&').replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&quot;/g,'"').replace(/&#039;|&apos;/g,"'"));return text&&text.length<=500?text:null;};
const httpsUrl=value=>typeof value==='string'&&value.length<=300&&/^https:\/\/[^\s]+$/.test(value)?value:null;
// The File title proof of a Commons answer: the answered page must be the requested file - its title equal to a canonical spelling of the requested `File:` title, or reached from one through the API's
// own `normalized`/`redirects` metadata (each entry must chain from a requested spelling to the answered title). Anything else is a mismatched response, never evidence about the requested file.
function provenFileTitle(body,fileName){
 const page=body?.query?.pages&&typeof body.query.pages==='object'&&!Array.isArray(body.query.pages)?Object.values(body.query.pages).find(item=>item&&typeof item==='object'):null;
 if(!page||typeof page.title!=='string'||!page.title)return {page:null,title:null};
 const spellings=new Set(['File:'+fileName,'File:'+fileName.replace(/_/g,' '),'File:'+fileName.replace(/ /g,'_')]);
 if(spellings.has(page.title))return {page,title:page.title};
 for(const list of [body?.query?.normalized,body?.query?.redirects]){
  if(!Array.isArray(list))continue;
  for(const hop of list){if(hop&&spellings.has(hop.from)&&hop.to===page.title)return {page,title:page.title};}
 }
 return {page,title:null};
}

// Parse -> {status:'present'|'absent'|'unusable'|'unverified', reference, sourceFile, fileTitle, license, licenseUrl, attribution, reason}. The answered page must prove the requested file (see
// provenFileTitle) and carry a url with an `image/*` mime - the API property is `mime`; a mismatched, titleless or non-image answer is `unverified`, never an absence and never present. A proven
// `missing` page is the verified absence of that file. An acceptable license without the attribution or license link it requires is `unusable`, exactly like an unsupported license.
export function parseCommonsImage(body,fileName){
 const none=reason=>({...blankPortrait(reason),fileTitle:null});
 if(typeof fileName!=='string'||!fileName.trim()||fileName.length>300)return none('bad_file_name');
 const {page,title}=provenFileTitle(body,fileName);
 if(!page)return none('malformed_response');
 if(!title)return none('title_mismatch');
 if(page.missing!==undefined)return {status:'absent',reason:'file_missing',reference:null,sourceFile:fileName,license:null,licenseUrl:null,attribution:null,fileTitle:title,proof:null};
 const info=Array.isArray(page.imageinfo)?page.imageinfo[0]:null;
 if(!info||typeof info!=='object')return none('malformed_response');
 if(typeof info.mime!=='string'||!info.mime.startsWith('image/'))return none('not_an_image');
 const reference=httpsUrl(info.url);
 if(!reference)return none('malformed_response');
 const meta=info.extmetadata&&typeof info.extmetadata==='object'?info.extmetadata:null;
 const verdict=commonsLicense(meta?.LicenseShortName?.value);
 const attribution=plainText(meta?.Attribution?.value)||plainText(meta?.Artist?.value);
 const licenseUrl=httpsUrl(meta?.LicenseUrl?.value);
 if(!verdict.acceptable)return {status:'unusable',reason:'license_unsupported',reference:null,sourceFile:fileName,license:verdict.shortName,licenseUrl,attribution,fileTitle:title,proof:null};
 if(verdict.requiresAttribution&&!attribution)return {status:'unusable',reason:'license_attribution_missing',reference:null,sourceFile:fileName,license:verdict.shortName,licenseUrl:null,attribution:null,fileTitle:title,proof:null};
 if(verdict.requiresLink&&!licenseUrl)return {status:'unusable',reason:'license_link_unusable',reference:null,sourceFile:fileName,license:verdict.shortName,licenseUrl:null,attribution,fileTitle:title,proof:null};
 return {status:'present',reason:null,reference,sourceFile:fileName,license:verdict.shortName,licenseUrl,attribution,fileTitle:title,proof:null};
}

// One portrait request round with the same timeout/coordinator discipline as `lookup` (explicit `wikidata` scope for both Wikimedia hosts, the same scope the EntityData host already uses).
async function portraitRequest({url,headers,fetchImpl,coordinator,scope,timeoutMs}){
 const controller=new AbortController();
 const timer=setTimeout(()=>controller.abort(),timeoutMs);
 let response;
 try{
  response=await (coordinator?coordinator.fetch(fetchImpl,url,{headers,signal:controller.signal},{scope}):fetchImpl(url,{headers,signal:controller.signal}));
 }catch(error){
  if(error?.code==='upstream_cooldown')return {status:'cooldown',reason:'upstream_cooldown',until:error.until??null};
  return {status:'failed',reason:'transport',detail:String(error?.name||'error')};
 }finally{clearTimeout(timer);}
 if(response.status===404)return {status:'absent_http',reason:'not_found'};
 if(response.status===429||response.status>=500)return {status:'failed',reason:'http_'+response.status};
 if(!response.ok)return {status:'failed',reason:'http_'+response.status};
 try{return {status:'ok',body:await response.json()};}
 catch{return {status:'failed',reason:'bad_json'};}
}
const portraitFailed=sent=>sent.status==='cooldown'?{...blankPortrait(sent.reason),status:'cooldown',reason:sent.reason,until:sent.until??null}:{...blankPortrait(sent.reason),status:'failed',reason:sent.reason};

// The portrait of ONE proven key. TMDB: one round. Wikidata: the entity round (P18) and, only for a candidate, the Commons round; a failure of either round is that round's failure, never an absence,
// and a cooldown at either round stops the unit as a wait. Every settled answer carries proof bound to the requested key: body-proven answers carry the response digest, and request-bound negatives (an
// HTTP 404, a missing entity) carry `requestBound: true` with a digest over the request itself, so a negative answer is always attributable to the record that carries the key - never keyless evidence.
export async function lookupPortrait({source,key,fetchImpl,coordinator=null,token='',timeoutMs=TIMEOUT_MS[source]}){
 if(source==='tmdb'){
  if(!TMDB_ID.test(String(key)))return blankPortrait('bad_key');
  const sent=await portraitRequest({url:TMDB_BASE+key,headers:{accept:'application/json',...(token?{authorization:'Bearer '+token}:{})},fetchImpl,coordinator,scope:'tmdb',timeoutMs});
  if(sent.status!=='ok'){
   if(sent.status==='absent_http')return {status:'absent',reason:sent.reason,reference:null,sourceFile:null,license:null,licenseUrl:null,attribution:null,proof:{source:'tmdb',key:String(key),entityId:null,type:'portrait',requestBound:true,responseDigest:await causeDigest({source:'tmdb',key:String(key),status:'not_found'})}};
   return portraitFailed(sent);
  }
  const parsed=parseTmdbPortrait(sent.body,key);
  if(parsed.status==='unverified'||!parsed.proof)return parsed;
  return {...parsed,proof:{...parsed.proof,responseDigest:await causeDigest(sent.body)}};
 }
 if(source==='wikidata'){
  if(!QID.test(String(key)))return blankPortrait('bad_key');
  const entity=await portraitRequest({url:WIKIDATA_BASE+key+'.json',headers:{accept:'application/json','user-agent':WIKIDATA_USER_AGENT},fetchImpl,coordinator,scope:'wikidata',timeoutMs:timeoutMs??TIMEOUT_MS.wikidata});
  if(entity.status!=='ok'){
   if(entity.status==='absent_http')return {status:'absent',reason:entity.reason,reference:null,sourceFile:null,license:null,licenseUrl:null,attribution:null,proof:{source:'wikidata',key:String(key),entityId:null,type:'portrait',requestBound:true,responseDigest:await causeDigest({source:'wikidata',key:String(key),status:'not_found'})}};
   return portraitFailed(entity);
  }
  const p18=parseWikidataP18(entity.body,key);
  if(p18.status==='unverified')return blankPortrait(p18.reason);
  if(p18.status==='absent')return {status:'absent',reason:p18.reason,reference:null,sourceFile:null,license:null,licenseUrl:null,attribution:null,proof:p18.proof?{...p18.proof,responseDigest:await causeDigest(entity.body)}:null};
  const proof={...p18.proof,fileName:p18.fileName,responseDigest:await causeDigest(entity.body)};
  const commonsUrl=COMMONS_API+'?action=query&format=json&prop=imageinfo&iiprop=url%7Cextmetadata%7Cmime&redirects=1&titles='+encodeURIComponent('File:'+p18.fileName);
  const image=await portraitRequest({url:commonsUrl,headers:{accept:'application/json','user-agent':WIKIDATA_USER_AGENT},fetchImpl,coordinator,scope:'wikidata',timeoutMs:timeoutMs??TIMEOUT_MS.wikidata});
  if(image.status!=='ok')return image.status==='absent_http'?{status:'absent',reason:image.reason,reference:null,sourceFile:p18.fileName,license:null,licenseUrl:null,attribution:null,proof}:{...portraitFailed(image),proof};
  const parsed=parseCommonsImage(image.body,p18.fileName);
  if(parsed.status==='unverified')return {...parsed,proof};
  return {...parsed,proof:{...proof,fileTitle:parsed.fileTitle,commonsResponseDigest:await causeDigest(image.body)}};
 }
 return blankPortrait('bad_key');
}
