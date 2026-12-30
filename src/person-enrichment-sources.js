// AIR-756 (ADR 0236 section 5) / AIR-757 (section 8). Person-scoped lookup by PROVEN keys only: TMDB person translations / also_known_as (key tmdb_person) and Wikidata ru label and aliases (key wikidata). A name search never identifies a Person.
// The portrait part (AIR-757) reuses the same identity proof: TMDB `profile_path` from the proven tmdb_person entity, then Wikidata P18 resolved through Wikimedia Commons with machine-readable license/attribution captured from the Commons API.
// Inert while the `person` scope row is off: the Person lane (src/person-enrichment-lane.js, run by the Person executor) is its only caller. Fetchers take an injected `fetchImpl`; nothing runs on GET; a transport failure is never reported as an absence.
import {clean,causeDigest} from './person-enrichment-plan.js';

export const TMDB_BASE='https://api.themoviedb.org/3/person/';
export const WIKIDATA_BASE='https://www.wikidata.org/wiki/Special:EntityData/';
const QID=/^Q[1-9][0-9]{0,12}$/;
const TMDB_ID=/^[1-9][0-9]{0,11}$/;

// Parse -> {status:'found'|'absent'|'unverified', candidates, externalIds, original, proof}. A response is accepted ONLY when it proves the entity that was asked for (TMDB: body.id equals the requested key; Wikidata: the
// entity keyed by the requested Q id, and its own id when present). A 200 with another id, an empty object or any other shape is `unverified` (a data problem, never an absence); `absent` needs a verified entity with nothing to offer.
// Candidates are typed by what they are: the TMDB original `name` (kind original), the ru translation (ru_translation), the also_known_as entries (aka), the Wikidata ru label (ru_label), its ru aliases (alias) and en label (original).
// AIR-1291. The gender each source states, from the response already read. TMDB: 1 female, 2 male, 3 non-binary, 0 not set. Wikidata P21 (best rank, deprecated ignored):
// female and trans woman, male and trans man, any other value or several different ones `other`. A body without the field says nothing and stores nothing.
const TMDB_GENDERS=['unknown','female','male','other'];
const WIKIDATA_GENDERS={Q6581072:'female',Q1052281:'female',Q6581097:'male',Q2449503:'male'};
const tmdbGender=body=>TMDB_GENDERS[body?.gender]&&Number.isInteger(body.gender)?{gender:TMDB_GENDERS[body.gender]}:{};
function wikidataGender(entity){
 const claims=entity?.claims;
 if(!claims||typeof claims!=='object')return {};
 const stated=(Array.isArray(claims.P21)?claims.P21:[]).filter(claim=>claim?.rank!=='deprecated');
 const preferred=stated.filter(claim=>claim.rank==='preferred');
 const values=new Set((preferred.length?preferred:stated).map(claim=>claim?.mainsnak?.datavalue?.value?.id).filter(Boolean).map(id=>WIKIDATA_GENDERS[id]??'other'));
 return {gender:values.size===0?'unknown':values.size===1?[...values][0]:'other'};
}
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
 return {status:'found',reason:null,...tmdbGender(body),candidates,externalIds,original,proof:{source:'tmdb',key:String(expectedId),entityId:String(body.id),language:'ru',type:'person'}};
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
 return {status:candidates.length?'found':'absent',reason:candidates.length?null:'no_names',...wikidataGender(entity),candidates,original:en||null,proof:{source:'wikidata',key:qid,entityId:qid,language:'ru',type:'entity'}};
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

// The machine-readable Commons license verdict from the extmetadata `LicenseShortName` (Extension:CommonsMetadata). The match is EXACT, never a prefix or shape guess: CC0 1.0 (with or without its long
// dedication suffix), the exact `Public domain`, and CC BY / CC BY-SA at a version Creative Commons actually published (1.0, 2.0, 2.5, 3.0, 4.0). A suffix is accepted only where that version really has it:
// `Unported` for 3.0 only, and a two-letter jurisdiction port only for a (version, jurisdiction) pair on the explicit `CC_PORTS` allowlist (4.0 is international; 1.0 is not accepted ported).
// Anything else - NC/ND variants, a version CC never published, an invented jurisdiction, GFDL, unknown text - is unsupported and the candidate is stored `unusable`. CC BY / CC BY-SA additionally require
// captured attribution AND a license link whose canonical identity (family, version, jurisdiction) equals the license named (see `licenseLinkMatches`); CC0 / public domain require neither.
const CC_VERSIONS=new Set(['1.0','2.0','2.5','3.0','4.0']);
// The EXPLICIT allowlist of published ported identities (jurisdiction code -> the BY / BY-SA versions Creative Commons published for it), never a product of "ported versions" x "known codes": a port
// exists for specific generations only (Germany: 2.0 and 3.0, not 2.5). It is a deliberately conservative supported subset; any (version, jurisdiction) pair not listed stays `unusable`.
// The listed pairs were checked by independent review against the official CC port registry (https://wiki.creativecommons.org/wiki/CC_Ports_by_Jurisdiction) and legal tools list (https://creativecommons.org/licenses/list.en). `uk` is England & Wales, which has only 2.0; Scotland 2.5 is a different jurisdiction with a different URI and is not listed.
const CC_PORTS=new Map([['de',['2.0','3.0']],['fr',['2.0','3.0']],['nl',['2.0','2.5','3.0']],['es',['2.0','2.5','3.0']],['it',['2.0','2.5','3.0']],['uk',['2.0']],['au',['2.0','2.5','3.0']],['at',['2.0','3.0']],['pl',['2.5','3.0']],['us',['3.0']]]);
export function commonsLicense(shortName){
 const name=clean(typeof shortName==='string'?shortName:'');
 if(/^CC0 1\.0(?: Universal \(CC0 1\.0\) Public Domain Dedication)?$/.test(name))return {acceptable:true,requiresAttribution:false,requiresLink:false,family:'cc0',shortName:name};
 if(name==='Public domain')return {acceptable:true,requiresAttribution:false,requiresLink:false,family:'public-domain',shortName:name};
 const match=/^CC (BY|BY-SA) ([0-9]\.[0-9])(?: (Unported)| ([a-z]{2}))?$/.exec(name);
 if(match){
  const [,kind,version,unported,jurisdiction]=match;
  const valid=CC_VERSIONS.has(version)&&(!unported||version==='3.0')&&(!jurisdiction||(CC_PORTS.get(jurisdiction)?.includes(version)??false));
  if(valid)return {acceptable:true,requiresAttribution:true,requiresLink:true,family:kind==='BY'?'cc-by':'cc-by-sa',version,...(jurisdiction?{jurisdiction}:{}),shortName:name};
 }
 return {acceptable:false,requiresAttribution:false,requiresLink:false,family:null,shortName:name||null};
}
// The license link must be the canonical Creative Commons URI of exactly the license named: https, creativecommons.org, /licenses/<by|by-sa>/<version>[/<jurisdiction>] with only the standard deed/legalcode
// tail, no credentials, port, query or fragment. An arbitrary HTTPS URL, a different family (BY-NC), another version or another jurisdiction is a conflict, never a usable link.
function licenseLinkMatches(verdict,value){
 if(typeof value!=='string'||value.length>300)return false;
 let url;try{url=new URL(value);}catch{return false;}
 if(url.protocol!=='https:'||url.hostname!=='creativecommons.org'||url.port||url.username||url.password||url.search||url.hash)return false;
 const parts=/^\/licenses\/(by|by-sa)\/([0-9]\.[0-9])(?:\/([a-z]{2}))?(?:\/(?:deed(?:\.[A-Za-z_-]+)?|legalcode(?:\.[A-Za-z_-]+)?)?)?$/.exec(url.pathname);
 if(!parts)return false;
 return parts[1]===(verdict.family==='cc-by'?'by':'by-sa')&&parts[2]===verdict.version&&(parts[3]??null)===(verdict.jurisdiction??null);
}
const plainText=value=>{const text=clean(String(value??'').replace(/<[^>]*>/g,' ').replace(/&amp;/g,'&').replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&quot;/g,'"').replace(/&#039;|&apos;/g,"'"));return text&&text.length<=500?text:null;};
const httpsUrl=value=>typeof value==='string'&&value.length<=300&&/^https:\/\/[^\s]+$/.test(value)?value:null;
// The File title proof of a Commons answer. The answer must hold exactly ONE page object (an ambiguous or malformed page set is never evidence), and that page's title must be reachable from a canonical
// spelling of the requested `File:` title through the API's own `normalized` and `redirects` metadata, followed hop by hop (normalized -> redirect chains included). A source title with two different
// targets is ambiguous and proves nothing. Anything else is a mismatched response, never evidence about the requested file.
function provenFileTitle(body,fileName){
 const pages=body?.query?.pages;
 if(!pages||typeof pages!=='object'||Array.isArray(pages))return {page:null,title:null,reason:'malformed_response'};
 const keys=Object.keys(pages);
 if(keys.length>1)return {page:null,title:null,reason:'ambiguous_pages'};
 const page=keys.length===1?pages[keys[0]]:null;
 if(!page||typeof page!=='object'||typeof page.title!=='string'||!page.title)return {page:null,title:null,reason:'malformed_response'};
 const reachable=new Set(['File:'+fileName,'File:'+fileName.replace(/_/g,' '),'File:'+fileName.replace(/ /g,'_')]);
 const hops=new Map();
 for(const list of [body?.query?.normalized,body?.query?.redirects]){
  if(!Array.isArray(list))continue;
  for(const hop of list){
   if(!hop||typeof hop.from!=='string'||typeof hop.to!=='string')continue;
   if(hops.has(hop.from)&&hops.get(hop.from)!==hop.to)return {page,title:null};
   hops.set(hop.from,hop.to);
  }
 }
 for(let guard=0;guard<=hops.size;guard++){
  let grew=false;
  for(const [from,to] of hops)if(reachable.has(from)&&!reachable.has(to)){reachable.add(to);grew=true;}
  if(!grew)break;
 }
 return {page,title:reachable.has(page.title)?page.title:null};
}

// Parse -> {status:'present'|'absent'|'unusable'|'unverified', reference, sourceFile, fileTitle, license, licenseUrl, attribution, reason}. The answered page must prove the requested file (see
// provenFileTitle) and carry a url with an `image/*` mime - the API property is `mime`; a mismatched, titleless or non-image answer is `unverified`, never an absence and never present. A proven
// `missing` page is the verified absence of that file. An acceptable license without the attribution or license link it requires is `unusable`, exactly like an unsupported license.
export function parseCommonsImage(body,fileName){
 const none=reason=>({...blankPortrait(reason),fileTitle:null});
 if(typeof fileName!=='string'||!fileName.trim()||fileName.length>300)return none('bad_file_name');
 const {page,title,reason}=provenFileTitle(body,fileName);
 if(!page)return none(reason);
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
 const rawLink=httpsUrl(meta?.LicenseUrl?.value);
 const licenseUrl=verdict.requiresLink?(licenseLinkMatches(verdict,rawLink)?rawLink:null):rawLink;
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
// HTTP 404 of a keyed TMDB/Wikidata entity request, a missing entity) carry `requestBound: true` with a digest over the request itself, so a negative answer is always attributable to the record that carries the key - never keyless evidence. A Commons endpoint 404 is NOT such a negative: it names no file, so it is a failed/unverified round (a stored usable portrait survives it); only a title-bound `missing` page
// inside a successful Commons answer is the absence of that file.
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
  return {...parsed,...tmdbGender(sent.body),proof:{...parsed.proof,responseDigest:await causeDigest(sent.body)}};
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
  const gender=wikidataGender(entity.body.entities[key]);
  if(p18.status==='absent')return {...gender,status:'absent',reason:p18.reason,reference:null,sourceFile:null,license:null,licenseUrl:null,attribution:null,proof:p18.proof?{...p18.proof,responseDigest:await causeDigest(entity.body)}:null};
  const proof={...p18.proof,fileName:p18.fileName,responseDigest:await causeDigest(entity.body)};
  const commonsUrl=COMMONS_API+'?action=query&format=json&prop=imageinfo&iiprop=url%7Cextmetadata%7Cmime&redirects=1&titles='+encodeURIComponent('File:'+p18.fileName);
  const image=await portraitRequest({url:commonsUrl,headers:{accept:'application/json','user-agent':WIKIDATA_USER_AGENT},fetchImpl,coordinator,scope:'wikidata',timeoutMs:timeoutMs??TIMEOUT_MS.wikidata});
  if(image.status!=='ok')return {...portraitFailed(image.status==='absent_http'?{status:'failed',reason:'http_404'}:image),proof};
  const parsed=parseCommonsImage(image.body,p18.fileName);
  if(parsed.status==='unverified')return {...parsed,proof};
  return {...parsed,...gender,proof:{...proof,fileTitle:parsed.fileTitle,commonsResponseDigest:await causeDigest(image.body)}};
 }
 return blankPortrait('bad_key');
}
