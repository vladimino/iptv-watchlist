// Identity of Letterboxd export codes from the Letterboxd film page the code's shortlink lands on.
// Pure: it receives already parsed ledger rows, imported identities and page observations, and returns decisions; it reads no
// file, storage, network or clock. The page parser (parseFilm of src/sources.js) is passed in, so the film page is read exactly
// as the Worker's metadata cache reads it. A decision is `accepted` only when every independent check agrees; any doubt is
// `owner_review` and any contradiction is `conflict`, because a wrong identity is worse than a missing one.
import {normTitle} from './letterboxd-match.js';

export const DECISIONS=Object.freeze(['accepted','provisional','owner_review','conflict','pending']);
// Queue order: title/year candidates and ambiguous rows first, then unmatched, then any other unresolved status.
export const QUEUE_ORDER=Object.freeze(['candidate','ambiguous','unmatched','provisional','conflict']);
export const CODE=/^[A-Za-z0-9]{1,16}$/;
export const RETRYABLE_REASONS=Object.freeze(['shortlink_missing']);
const TMDB=/^\d{1,10}$/;
const FILM_PATH=/^\/film\/[a-z0-9-]+\/$/;
const yearOf=value=>/^\d{4}$/.test(String(value??''))?Number(value):null;
const relTokens=value=>String(value||'').toLowerCase().trim().split(/\s+/).filter(Boolean);
const CONFLICT_REASONS=new Set(['shortlink_mismatch','canonical_mismatch','tmdb_multiple','title_differs','year_disagrees','tmdb_already_imported','duplicate_tmdb','historical_alias_conflict','intent_conflict','verified_conflict']);
const PARSER_REASONS=new Set(['unparsable_page','metadata_unparsed']);
const INCOMPLETE_REASONS=new Set(['shortlink_missing','tmdb_missing','tmdb_type_missing','title_missing','page_year_missing','export_year_missing']);

export function boundReasons(reasons){
 return [...new Set((Array.isArray(reasons)?reasons:[reasons]).filter(reason=>typeof reason==='string'&&reason.length>0&&reason.length<=64))].slice(0,8);
}
export function reasonKind(reasons){
 const list=boundReasons(reasons);
 if(list.some(reason=>CONFLICT_REASONS.has(reason)))return 'conflict';
 if(list.some(reason=>PARSER_REASONS.has(reason)))return 'parser';
 if(list.some(reason=>INCOMPLETE_REASONS.has(reason)))return 'page_incomplete';
 return 'review';
}
export function isRetryableReason(reason){return RETRYABLE_REASONS.includes(reason);}

// A boxd.it short code from a link href. Extra rel tokens, a trailing slash and a protocol-relative URL are the same code.
export function parseBoxdCode(href,base){
 if(!href)return null;
 let url;try{url=new URL(String(href),base||'https://letterboxd.com/');}catch{return null;}
 if(url.protocol!=='https:'||url.hostname!=='boxd.it'||url.username||url.password||url.port)return null;
 const parts=url.pathname.split('/').filter(Boolean);
 if(parts.length!==1||!CODE.test(parts[0]))return null;
 return parts[0];
}

// ledgerRows: parsed matches.jsonl lines of the reconciliation; importedItems: parsed plan.jsonl items ({lid, tmdb}).
// Returns the ordered queue of unresolved export films and the identities that are already imported.
export function buildQueue(ledgerRows,importedItems){
 const importedCodes=new Set(),importedTmdb=new Set();
 for(const item of importedItems){if(typeof item?.lid==='string')importedCodes.add(item.lid);if(TMDB.test(String(item?.tmdb??'')))importedTmdb.add(String(item.tmdb));}
 const counts={ledgerMatches:0,acceptedInLedger:0,alreadyImported:0,invalidCode:0,duplicateCode:0,queued:0},seen=new Set(),queue=[];
 for(const row of ledgerRows){
  if(row?.type!=='match')continue;
  counts.ledgerMatches++;
  if(row.status==='accepted'){counts.acceptedInLedger++;continue;}
  if(typeof row.code!=='string'||!CODE.test(row.code)){counts.invalidCode++;continue;}
  if(importedCodes.has(row.code)){counts.alreadyImported++;continue;}
  if(seen.has(row.code)){counts.duplicateCode++;continue;}
  seen.add(row.code);
  queue.push({code:row.code,group:QUEUE_ORDER.includes(row.status)?row.status:'other',name:String(row.name??''),year:yearOf(row.year),ledgerTmdbId:TMDB.test(String(row.tmdbId??''))?String(row.tmdbId):null});
 }
 const rank=group=>{const i=QUEUE_ORDER.indexOf(group);return i<0?QUEUE_ORDER.length:i;};
 queue.sort((a,b)=>rank(a.group)-rank(b.group)||(a.code<b.code?-1:a.code>b.code?1:0));
 counts.queued=queue.length;
 return {queue,importedCodes,importedTmdb,counts};
}

// Where a redirect may go: https on boxd.it or letterboxd.com only. Returns the absolute URL or null.
export function allowedHop(location,base){
 let url;try{url=new URL(location,base);}catch{return null;}
 if(url.protocol!=='https:'||!['boxd.it','letterboxd.com'].includes(url.hostname)||url.username||url.password||url.port)return null;
 return url;
}
export const isFilmPage=url=>url?.hostname==='letterboxd.com'&&FILM_PATH.test(url.pathname)&&!url.search;

// A bot-protection or challenge page. It stops the run: the resolver never tries to get past one.
// A stop the bounded resolver must keep. A challenge, 403 or 429 is not a missing film and is not retried inside the same step.
export function transportStop(status,headers,html=''){
 if(isChallenge(status,headers,html))return 'challenge';
 if(status===403)return 'forbidden';
 if(status===429)return 'rate_limited';
 return null;
}
export function isChallenge(status,headers,html=''){
 if(String(headers?.get?.('cf-mitigated')??'').toLowerCase()==='challenge')return true;
 if(status!==200&&status!==404&&/cf-chl|challenge-platform|just a moment\.\.\.|attention required|captcha/i.test(html))return true;
 return status===200&&/\/cdn-cgi\/challenge-platform\/|cf-chl-opt|<title>\s*just a moment/i.test(html);
}

// The evidence one film page carries. tools: {parseFilm, attr, extractYear} loaded from src/sources.js.
// The returned object holds no HTML; it is what the private checkpoint stores.
export function pageEvidence(html,landing,{parseFilm,attr,extractYear}){
 let film;try{film=parseFilm(html,{});}catch{return {kind:'unparsable_page',path:landing.pathname};}
 const linkHref=rel=>{const tag=[...html.matchAll(/<link\b[^>]*>/gi)].map(m=>m[0]).find(tag=>relTokens(attr(tag,'rel')).includes(rel));return tag?attr(tag,'href'):null;};
 const shortlink=linkHref('shortlink'),canonical=linkHref('canonical');
 const shortCode=parseBoxdCode(shortlink,landing);
 let canonicalPath=null;if(canonical){try{const url=new URL(canonical,landing);canonicalPath=url.hostname==='letterboxd.com'?url.pathname:'off_site';}catch{canonicalPath='invalid';}}
 // parseFilm reads the first data-tmdb-id; every one is collected so that a page carrying two different ids is a conflict.
 const tmdbIds=[...new Set([film.tmdbId,...[...html.matchAll(/data-tmdb-id="(\d+)"/g)].map(m=>m[1])].filter(Boolean).map(String))].sort();
 const tmdbTypes=[...new Set([...html.matchAll(/data-tmdb-type="([a-z]+)"/g)].map(m=>m[1]))].sort();
 const ogTag=[...html.matchAll(/<meta\b[^>]*>/gi)].map(m=>m[0]).find(tag=>attr(tag,'property')==='og:title');
 const ogYear=ogTag?extractYear(attr(ogTag,'content')):null;
 let ldYear=null;
 try{
  const raw=html.match(/<script\b[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/)?.[1],meta=JSON.parse(raw.replace(/\/\*[\s\S]*?\*\//g,''));
  const events=Array.isArray(meta.releasedEvent)?meta.releasedEvent:meta.releasedEvent?[meta.releasedEvent]:[];
  ldYear=yearOf(String(events[0]?.startDate??'').slice(0,4));
 }catch{}
 const years=[...new Set([ogYear,ldYear].filter(Boolean))];
 const real=realMarkupIdentity(html,landing);
 return {kind:'page',path:landing.pathname,shortCode,shortlinkPresent:!!shortlink,canonicalPath,...real,tmdbIds,tmdbTypes,title:film.original?String(film.original):null,aliases:Array.from(film.aliases||[],String).filter(alias=>alias!==film.original),years};
}

// AIR-806 (ADR 0217 / AIR-678 finding 2): a real Letterboxd film page carries no `<link rel="shortlink|canonical">`. Its boxd.it code is the value of
// `<input id="url-field-film-N">` and its canonical path is `<meta property="og:url">`. These fields are ADDITIVE: `shortCode`, `shortlinkPresent` and
// `canonicalPath` keep their legacy meaning (first link rel tag only), so no existing consumer verdict changes.
//   boxdCode / boxdCodeState: 'ok' | 'absent' | 'invalid' | 'conflict'      ogPath / ogPathState: 'ok' | 'absent' | 'foreign' | 'invalid' | 'conflict'
// `ok` is an extraction result, never verified identity: it says the page's own markup names one code/path and no other observation contradicts it.
// A state other than `ok` carries no value. Every relevant observation is collected independently of the legacy projection, real markup and ALL link rel tags
// alike: two different valid values are `conflict`; a present observation that cannot be read (malformed, foreign, duplicate attribute, empty) is never absence
// and never agrees by construction; link rel tags only cross-check, so a page with rel tags and no real markup stays `absent`. Whether the path is the landing
// path is a separate observation left to the consumer (S4).
// The scan is bounded to what a tag is: comments, script/style/textarea/title contents and quoted attribute values are never read as markup, element and
// attribute names must match exactly (no data-* lookalike, no word-boundary hit), and a repeated relevant attribute is unreadable, not "the first one".
const MARKUP_TOKEN=/<!--[\s\S]*?(?:-->|$)|<(script|style|textarea|title)\b(?:"[^"]*"|'[^']*'|[^>"'])*>[\s\S]*?(?:<\/\1\s*>|$)|<([a-zA-Z][^\s\/>"'=<]*)((?:\s+[^\s"'<>\/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*)\s*\/?>|<\/([a-zA-Z][^\s>\/]*)[^>]*>/gi;
const MARKUP_ATTR=/\s+([^\s"'<>\/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
// Elements inside a <template> are inert content, not page elements: skipped, nesting counted, an unclosed template swallows the rest as in HTML.
function markupElements(html){
 const elements=[];let residual='',last=0,templateDepth=0;
 for(const match of html.matchAll(MARKUP_TOKEN)){
  residual+=html.slice(last,match.index)+' ';last=match.index+match[0].length;
  if(match[4]){if(match[4].toLowerCase()==='template')templateDepth=Math.max(0,templateDepth-1);continue;}
  if(!match[2])continue;
  const name=match[2].toLowerCase();
  if(name==='template'){templateDepth++;continue;}
  if(templateDepth)continue;
  const attrs=new Map();
  for(const a of (match[3]||'').matchAll(MARKUP_ATTR)){const key=a[1].toLowerCase();(attrs.get(key)||attrs.set(key,[]).get(key)).push(a[2]??a[3]??a[4]??'');}
  elements.push({name,attrs});
 }
 return {elements,residual:residual+html.slice(last)};
}
// Attribute values carry HTML character references (`rel="short&#108;ink"` is a shortlink). Numeric references and the five basic named ones are decoded in one pass;
// anything else that looks like a reference is ambiguous, and ambiguity is never read as "not relevant".
const NAMED_REFERENCES={amp:'&',lt:'<',gt:'>',quot:'"',apos:"'"};
function decodeReferences(raw){
 let ambiguous=false;
 const text=raw.replace(/&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([A-Za-z][A-Za-z0-9]{0,31}));?/g,(whole,dec,hex,named)=>{
  if(dec!==undefined||hex!==undefined){const point=dec!==undefined?Number(dec):parseInt(hex,16);if(!point||point>0x10FFFF||(point>=0xD800&&point<=0xDFFF)){ambiguous=true;return whole;}return String.fromCodePoint(point);}
  if(whole.endsWith(';')&&Object.hasOwn(NAMED_REFERENCES,named))return NAMED_REFERENCES[named];
  ambiguous=true;return whole;
 });
 return {text,ambiguous};
}
// One page value. v: the normalized value or null; bad: why it could not be read.
const bad=kind=>({v:null,bad:kind});
const readCode=(values,landing)=>{if(values.length!==1||values[0].ambiguous)return bad('invalid');const code=parseBoxdCode(values[0].text,landing);return code?{v:code}:bad('invalid');};
function readPath(values,landing){
 if(values.length!==1||values[0].ambiguous||!values[0].text.trim())return bad('invalid');
 let url;try{url=new URL(values[0].text,landing);}catch{return bad('invalid');}
 if(url.protocol!=='https:'||url.hostname!=='letterboxd.com'||url.username||url.password||url.port)return bad('foreign');
 return FILM_PATH.test(url.pathname)&&!url.search&&!url.hash?{v:url.pathname}:bad('invalid');
}
function settleObservations(observations){
 if(!observations.length)return {value:null,state:'absent'};
 const values=[...new Set(observations.filter(o=>o.v!==undefined&&o.v!==null).map(o=>o.v))];
 if(values.length>1)return {value:null,state:'conflict'};
 const unreadable=observations.filter(o=>o.v===null||o.v===undefined).map(o=>o.bad);
 if(unreadable.length)return {value:null,state:unreadable.every(kind=>kind==='foreign')?'foreign':'invalid'};
 return observations.some(o=>o.real)?{value:values[0],state:'ok'}:{value:null,state:'absent'};
}
function realMarkupIdentity(html,landing){
 const {elements,residual}=markupElements(html),codes=[],paths=[];
 for(const {name,attrs} of elements){
  const get=key=>(attrs.get(key)||[]).map(decodeReferences);
  const names=(list,test)=>list.some(v=>v.ambiguous||test(v.text));
  if(name==='input'){const ids=get('id');if(names(ids,text=>/^url-field-film-\d+$/.test(text)))codes.push({real:true,...(ids.length===1&&!ids[0].ambiguous?readCode(get('value'),landing):bad('invalid'))});}
  if(name==='meta'){const props=get('property');if(names(props,text=>text==='og:url'))paths.push({real:true,...(props.length===1&&!props[0].ambiguous?readPath(get('content'),undefined):bad('invalid'))});}
  if(name==='link'){
   const rels=get('rel'),unsure=rels.some(v=>v.ambiguous),tokens=rels.flatMap(v=>relTokens(v.text)),single=rels.length===1&&!unsure;
   // An ambiguous rel could be either kind: both observations become unreadable rather than dropping out.
   if(unsure||tokens.includes('shortlink'))codes.push({real:false,...(single?readCode(get('href'),landing):bad('invalid'))});
   if(unsure||tokens.includes('canonical'))paths.push({real:false,...(single?readPath(get('href'),landing):bad('invalid'))});
  }
 }
 // A relevant element the scan could not read as a tag (no space between attributes, a stray quote) is a present, unreadable observation, never absence.
 for(const tag of residual.match(/<(?:input|meta|link)\b[^>]*>?/gi)||[]){
  const kind=tag.slice(1,5).toLowerCase(),reference=/&/.test(tag);
  if(kind==='inpu'&&(/url-field/i.test(tag)||reference))codes.push({real:true,...bad('invalid')});
  if(kind==='meta'&&(/og:url/i.test(tag)||reference))paths.push({real:true,...bad('invalid')});
  if(kind==='link'){const shortlink=/shortlink/i.test(tag),canonical=/canonical/i.test(tag);
   if(shortlink||reference)codes.push({real:false,...bad('invalid')});
   if(canonical||reference)paths.push({real:false,...bad('invalid')});}
 }
 const code=settleObservations(codes),path=settleObservations(paths);
 return {boxdCode:code.value,boxdCodeState:code.state,ogPath:path.value,ogPathState:path.state};
}

// The checks of one film against its own page observation, without looking at other films.
function ownChecks(entry,obs){
 const conflict=[],review=[];
 if(!obs)return {status:'pending',reasons:['not_fetched']};
 if(obs.kind==='failed')return {status:'pending',reasons:['fetch_failed']};
 if(obs.kind!=='page')return {status:'owner_review',reasons:[obs.kind]};
 if(obs.shortlinkPresent){if(obs.shortCode!==entry.code)conflict.push('shortlink_mismatch');}
 else if(obs.redirectCode!==entry.code)review.push('shortlink_missing');
 if(obs.canonicalPath&&obs.canonicalPath!==obs.path)conflict.push('canonical_mismatch');
 if(!obs.tmdbIds.length)review.push('tmdb_missing');
 else if(obs.tmdbIds.length>1)conflict.push('tmdb_multiple');
 if(obs.tmdbIds.length&&!(obs.tmdbTypes.length===1&&obs.tmdbTypes[0]==='movie'))review.push(obs.tmdbTypes.length?'tmdb_not_movie':'tmdb_type_missing');
 const name=normTitle(entry.name);
 if(!name||!obs.title)review.push('title_missing');
 else if(normTitle(obs.title)!==name){if(obs.aliases.some(alias=>normTitle(alias)===name))review.push('title_alias_only');else conflict.push('title_differs');}
 if(obs.years.length>1)review.push('page_year_inconsistent');
 // ADR 0277: a page without a year (an unreleased film) is not a finding; there is nothing to compare the export year with.
 else if(!obs.years.length){}
 else if(!entry.year)review.push('export_year_missing');
 else{const delta=Math.abs(obs.years[0]-entry.year);if(delta===1)review.push('year_off_by_one');else if(delta>1)conflict.push('year_disagrees');}
 // The ledger's title/year candidate pointed at a stored film with another TMDB id: likely a remake or namesake.
 if(entry.ledgerTmdbId&&obs.tmdbIds.length===1&&entry.ledgerTmdbId!==obs.tmdbIds[0])review.push('ledger_candidate_differs');
 if(entry.group==='ambiguous')review.push('ledger_ambiguous');
 return conflict.length?{status:'conflict',reasons:[...conflict,...review]}:review.length?{status:'owner_review',reasons:review}:{status:'accepted',reasons:[]};
}

// queue: buildQueue().queue; observations: Map code -> evidence; imported: buildQueue() result.
// Cross-film checks (duplicate TMDB id, same title and year) run over every observed film, so a film observed later can turn
// an earlier clean result into a conflict. A clean result is therefore `accepted` only once every queued film is observed;
// until then, in a run bounded to a wave or stopped early, it is `provisional` (`queue_incomplete`) and carries no TMDB id.
export function decide(queue,observations,{importedTmdb}){
 const own=queue.map(entry=>({entry,obs:observations.get(entry.code)??null,...ownChecks(entry,observations.get(entry.code))}));
 const queueObserved=own.every(item=>item.status!=='pending');
 const tmdbOwners=new Map(),titleYear=new Map();
 for(const item of own){
  const tmdb=item.obs?.kind==='page'&&item.obs.tmdbIds.length===1?item.obs.tmdbIds[0]:null;
  if(tmdb){if(!tmdbOwners.has(tmdb))tmdbOwners.set(tmdb,new Set());tmdbOwners.get(tmdb).add(item.entry.code);}
  const key=normTitle(item.entry.name)+'|'+(item.entry.year??'');
  if(!titleYear.has(key))titleYear.set(key,new Set());titleYear.get(key).add(item.entry.code);
 }
 return own.map(({entry,obs,status,reasons})=>{
  const tmdbId=obs?.kind==='page'&&obs.tmdbIds.length===1?obs.tmdbIds[0]:null,extra=[];
  let final=status;
  if(tmdbId&&importedTmdb.has(tmdbId)){extra.push('tmdb_already_imported');final='conflict';}
  if(tmdbId&&tmdbOwners.get(tmdbId).size>1){extra.push('duplicate_tmdb');final='conflict';}
  // Two export films with one normalized title and year (a remake in the same year, a namesake) are never accepted.
  if(titleYear.get(normTitle(entry.name)+'|'+(entry.year??'')).size>1){extra.push('same_title_year');if(final==='accepted')final='owner_review';}
  if(final==='pending')return {code:entry.code,group:entry.group,decision:'pending',reasons,tmdbId:null,filmPath:null};
  if(final==='accepted'&&!queueObserved)return {code:entry.code,group:entry.group,decision:'provisional',reasons:['queue_incomplete'],tmdbId:null,observedTmdbIds:obs.tmdbIds,filmPath:obs.path,method:null};
  return {code:entry.code,group:entry.group,decision:final,reasons:[...reasons,...extra],tmdbId:final==='accepted'?tmdbId:null,observedTmdbIds:obs?.tmdbIds??[],filmPath:obs?.path??null,method:final==='accepted'?'letterboxd_page':null};
 });
}

// Aggregate counts only: no code, name, path or TMDB id. `progress` tells how far each queue group (wave) is observed;
// `final` is true only when the whole queue is observed, the only state in which decisions are final and `accepted` exists.
export function summarize(decisions,queueCounts){
 const zero=()=>Object.fromEntries(DECISIONS.map(name=>[name,0]));
 const byDecision=zero(),byGroup={},progress={},reasons={};
 for(const row of decisions){
  byDecision[row.decision]++;(byGroup[row.group]||=zero())[row.decision]++;
  const wave=progress[row.group]||={queued:0,observed:0,pending:0};wave.queued++;wave[row.decision==='pending'?'pending':'observed']++;
  for(const reason of row.reasons)reasons[reason]=(reasons[reason]||0)+1;
 }
 for(const wave of Object.values(progress))wave.waveObserved=wave.pending===0;
 return {queue:queueCounts,final:byDecision.pending===0,progress,byDecision,byGroup,reasons:Object.fromEntries(Object.entries(reasons).sort(([a],[b])=>a<b?-1:1))};
}
