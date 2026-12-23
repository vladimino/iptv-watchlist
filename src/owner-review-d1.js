// ADR 0081, ADR 0162. Owner-reviewed Film titles and Person names. D1 is the only
// authority: the domain is served only while its marker says mode d1. A marker in
// any other mode, a missing binding, a missing schema_contract, a missing version
// row or missing tables fails closed. Only the explicit local stand-in
// (OWNER_REVIEW_DB_OPTIONAL=standin) keeps the R2 object, for development and the
// test harness. The writer fence stays: a commit is refused unless writes is open.
// A d1 read takes the marker, the rows and the marker again. One
// disagreement retries once; a second fails closed. A later consistent
// generation is the one the response reports.
// One commit is one batch, and a document above that budget is refused before
// any row is deleted. The R2 object is a mirror written after each commit.
// AIR-808 S3.6 (ADR 0243 decision 3): with the search index maintenance enabled the commit also carries the index units of the Films whose owner evidence changes and their proofs, in the same
// batch (src/film-search-index-unit.js planOwnerIndexUnits); while the static gate is closed the batch is exactly the legacy one. The only import is that planner (the Worker bundle supplies it).
import {planOwnerIndexUnits} from './film-search-index-unit.js';

export const OWNER_REVIEWS_KEY='admin/owner-reviews.json';
export const OWNER_REVIEW_MAX_STATEMENTS=950;
export const OWNER_REVIEW_MAX_BATCH_BYTES=1000000;
export const OWNER_REVIEW_MAX_STATEMENT_BYTES=90000;
const FENCE_SQL='UPDATE owner_review_cas SET ok=changes() WHERE id=1';
// The canonical fence builder of the Film writers (src/canonical-mutations.js `fenced.assertSql`): the same text, so the index proofs of this batch are ordinary Film fence rows. tests/film-search-index-owner-writer.mjs pins the identity.
export const assertSql=condition=>'INSERT INTO film_person_cas (id,ok) VALUES (1,(SELECT CASE WHEN EXISTS (SELECT 1 FROM film_person_cas WHERE id=1) AND ('+condition+') THEN 1 ELSE 0 END)) ON CONFLICT(id) DO UPDATE SET ok=excluded.ok';
const DELETE_SQL='DELETE FROM owner_review_entry';
const ROW_SQL='INSERT INTO owner_review_entry (kind,source_key,payload_json,identity_link,identity_state,generation) VALUES ';
const JSON_PUT={httpMetadata:{contentType:'application/json'}};
const D1_BOUND_PARAMETERS=100;
const ENTRY_SQL='SELECT kind, source_key, payload_json, identity_link, identity_state, generation FROM owner_review_entry ORDER BY kind, source_key';

function failed(code,cause){const error=new Error(code);error.code=code;if(cause)error.cause=cause;return error;}
function binding(db){return typeof db?.prepare==='function';}
function database(source){return source&&typeof source.prepare==='function'?source:source?.DB;}
function standin(source){return source?.OWNER_REVIEW_DB_OPTIONAL==='standin';}
// AIR-541 (ADR 0177): a caught storage error is a TEMPORARY outage only when its own text names a transport, timeout or overload failure. An unknown error, a missing table or column,
// a schema, syntax or constraint error is structural and stays a hard refusal. The same function is kept in src/published-epg.js, src/discovery-authority.js, src/film-person-authority.js and src/owner-review-d1.js (tests/mirror-fault-classifier.mjs asserts they agree).
const STRUCTURAL_STORAGE_ERROR=/no such (table|column)|has no column|syntax error|SQLITE_ERROR|SQLITE_CONSTRAINT|constraint failed|datatype mismatch|malformed|no such|not authorized|SQLITE_AUTH|SQLITE_READONLY|SQLITE_CORRUPT/i;
const TRANSIENT_STORAGE_ERROR=/overloaded|timed? ?out|timeout|network connection lost|connection (lost|reset|closed)|temporar|too many requests|try again|SQLITE_BUSY|database is locked|durable object.*(reset|overloaded)|internal error|service unavailable|storage operation exceeded/i;
export function transientStorageCause(cause){
 const text=String(cause?.message??cause??'');
 if(!text||STRUCTURAL_STORAGE_ERROR.test(text))return false;
 return TRANSIENT_STORAGE_ERROR.test(text);
}
function legacyResult(version){return {legacy:true,mode:'standin',tables:false,version:version??null,failClosed:false};}
function closedResult(version,cause){return {legacy:false,mode:null,tables:false,version:version??null,failClosed:true,...(transientStorageCause(cause)?{temporary:true}:{})};}
function bytesOf(sql,params){
 let size=new TextEncoder().encode(sql).length;
 for(const value of params)size+=value==null?4:new TextEncoder().encode(String(value)).length+2;
 return size;
}
function overBudget(statements){
 if(statements.length>OWNER_REVIEW_MAX_STATEMENTS)return true;
 let bytes=0;
 for(const [sql,params] of statements){
  const size=bytesOf(sql,params);
  if(size>OWNER_REVIEW_MAX_STATEMENT_BYTES)return true;
  bytes+=size;
  if(bytes>OWNER_REVIEW_MAX_BATCH_BYTES)return true;
 }
 return false;
}
async function one(db,sql,params=[]){
 if(binding(db))return (await db.prepare(sql).bind(...params).first())??null;
 return (await db.get(sql,params))??null;
}
async function many(db,sql,params=[]){
 if(binding(db))return (await db.prepare(sql).bind(...params).all()).results||[];
 return (await db.all(sql,params))||[];
}
async function fenced(db,statements){
 if(typeof db.batch!=='function')throw failed('owner_review_unavailable');
 if(statements.some(([,params])=>params.length>D1_BOUND_PARAMETERS))throw failed('owner_review_unavailable');
 const prepared=statements.map(([sql,params])=>db.prepare(sql).bind(...params));
 try{await db.batch(prepared);}
 catch(error){
  const message=String(error?.message||error);
  if(/CHECK constraint failed|schema_contract_downgrade/i.test(message))throw failed('owner_review_cas',error);
  throw failed('owner_review_unavailable',error);
 }
}
function plain(value){return !!value&&typeof value==='object'&&!Array.isArray(value);}
export function ownerReviewDocument(body){
 if(!plain(body)||body.contractVersion!==1||!plain(body.films)||!plain(body.people))return null;
 return {contractVersion:1,films:{...body.films},people:{...body.people}};
}
function sameValue(left,right){
 if(left===right)return true;
 if(typeof left!==typeof right||left===null||right===null||Array.isArray(left)!==Array.isArray(right))return false;
 if(Array.isArray(left))return left.length===right.length&&left.every((item,index)=>sameValue(item,right[index]));
 if(typeof left==='object'){const keys=Object.keys(left);return keys.length===Object.keys(right).length&&keys.every(key=>Object.prototype.hasOwnProperty.call(right,key)&&sameValue(left[key],right[key]));}
 return false;
}
function payload(record){return JSON.stringify(record===undefined?null:record);}
function revisionOf(generation){return 'd1:'+generation;}
export function ownerReviewRevision(generation){return revisionOf(generation);}

export async function readAuthority(source){
 const db=database(source);
 if(!binding(db))return standin(source)?legacyResult(null):closedResult(null);
 let version;
 try{version=(await one(db,'SELECT version FROM schema_contract WHERE id=1'))?.version??null;}
 catch(error){
  if(/no such table/i.test(String(error?.message||error))&&standin(source))return legacyResult(null);
  return closedResult(null,error);
 }
 const numeric=Number(version);
 if(version==null||!Number.isFinite(numeric))return standin(source)?legacyResult(null):closedResult(version);
 let names;
 try{names=(await many(db,"SELECT name FROM sqlite_master WHERE type='table' AND name IN ('owner_review_entry','owner_review_authority','owner_review_cas')")).map(row=>row.name);}
 catch(error){return closedResult(numeric,error);}
 const tables=names.includes('owner_review_entry')&&names.includes('owner_review_authority')&&names.includes('owner_review_cas');
 if(!tables)return numeric<9&&standin(source)?legacyResult(numeric):closedResult(numeric);
 let row;
 try{row=await one(db,'SELECT mode, generation, mirror_generation AS mirrorGeneration, mirror_etag AS mirrorEtag, writes FROM owner_review_authority WHERE id=1');}
 catch(error){return {legacy:false,mode:null,tables:true,version,failClosed:true,...(transientStorageCause(error)?{temporary:true}:{})};}
 if(!row||row.mode!=='d1'||(row.writes!=='open'&&row.writes!=='held'))return {legacy:false,mode:null,tables:true,version,failClosed:true};
 return {legacy:false,mode:row.mode,tables:true,version,failClosed:false,generation:Number(row.generation),mirrorGeneration:Number(row.mirrorGeneration),mirrorEtag:row.mirrorEtag??null,writes:row.writes,revision:revisionOf(Number(row.generation))};
}

export async function readDocument(db){
 let rows;
 try{rows=await many(db,'SELECT kind, source_key, payload_json, identity_link, identity_state FROM owner_review_entry ORDER BY kind, source_key');}
 catch{return null;}
 const films={},people={};
 for(const row of rows){
  let parsed;
  try{parsed=JSON.parse(row.payload_json);}catch{return null;}
  if(row.kind==='film')films[row.source_key]=parsed;
  else if(row.kind==='person')people[row.source_key]=parsed;
  else return null;
 }
 return {contractVersion:1,films,people};
}
function documentFrom(rows,generation){
 const films={},people={};
 for(const row of rows){
  if(Number(row.generation)!==generation)return null;
  let parsed;
  try{parsed=JSON.parse(row.payload_json);}catch{return null;}
  if(row.kind==='film')films[row.source_key]=parsed;
  else if(row.kind==='person')people[row.source_key]=parsed;
  else return null;
 }
 return {contractVersion:1,films,people};
}
export async function readFenced(source){
 const db=database(source);
 if(!binding(db))return {ok:false};
 for(let attempt=0;attempt<2;attempt++){
  let before,rows,after;
  try{
   before=await one(db,'SELECT mode, generation, writes FROM owner_review_authority WHERE id=1');
   rows=await many(db,ENTRY_SQL);
   after=await one(db,'SELECT mode, generation, writes FROM owner_review_authority WHERE id=1');
  }catch(error){return {ok:false,...(transientStorageCause(error)?{temporary:true}:{})};}
  if(!before||!after||!rows)continue;
  if(before.mode!==after.mode||Number(before.generation)!==Number(after.generation)||before.writes!==after.writes)continue;
  const generation=Number(before.generation);
  const body=documentFrom(rows,generation);
  if(!body)continue;
  const links=rows.map(row=>({kind:row.kind,sourceKey:row.source_key,identityLink:row.identity_link??null,identityState:row.identity_state}));
  return {ok:true,mode:before.mode,generation,writes:before.writes,body,links};
 }
 return {ok:false};
}

async function classify(db,kind,sourceKey){
 const held={identityLink:null,identityState:'held'};
 try{
  if(kind==='person'){
   const role=sourceKey.startsWith('person:')?sourceKey.slice('person:'.length):sourceKey;
   const rows=await many(db,'SELECT id FROM person WHERE id=? OR role_id=?',[sourceKey,role]);
   if(rows.length!==1||typeof rows[0].id!=='string'||!rows[0].id.startsWith('person:'))return held;
   return {identityLink:rows[0].id,identityState:'verified'};
  }
  const found=new Set();
  if(!sourceKey.startsWith('tmdb_tv')){
   for(const row of await many(db,'SELECT id FROM film WHERE id=?',['film:'+sourceKey]))if(typeof row.id==='string')found.add(row.id);
   const redirect=await many(db,'SELECT to_film_id AS id FROM film_redirect WHERE from_id=?',['film:'+sourceKey]);
   for(const row of redirect)if(typeof row.id==='string')found.add(row.id);
   const movie=/^tmdb_(\d+)$/.exec(sourceKey);
   if(movie){
    const links=await many(db,"SELECT film_id AS id FROM film_external_id WHERE scheme='tmdb' AND value=? AND trusted=1 AND conflicting=0",[movie[1]]);
    for(const row of links)if(typeof row.id==='string')found.add(row.id);
   }else if(!sourceKey.startsWith('tmdb_')){
    const links=await many(db,"SELECT film_id AS id FROM film_external_id WHERE scheme='letterboxd' AND value=? AND trusted=1 AND conflicting=0",[sourceKey]);
    for(const row of links)if(typeof row.id==='string')found.add(row.id);
   }
  }
  if(found.size!==1)return held;
  const id=[...found][0];
  if(!id.startsWith('film:'))return held;
  return {identityLink:id,identityState:'verified'};
 }catch(error){
  if(/no such table/i.test(String(error?.message||error)))return held;
  return held;
 }
}

function entriesOf(document){
 const rows=[];
 for(const [sourceKey,slice] of Object.entries(document.films))rows.push(['film',sourceKey,slice]);
 for(const [sourceKey,slice] of Object.entries(document.people))rows.push(['person',sourceKey,slice]);
 return rows;
}
// The classified rows the batch writes: the document entries with their identity link and state, read once.
async function classifiedRows(db,document){
 const rows=[];
 for(const [kind,sourceKey,slice] of entriesOf(document)){
  const link=await classify(db,kind,sourceKey);
  rows.push({kind,sourceKey,payload:payload(slice),link:link.identityLink,state:link.identityState});
 }
 return rows;
}
// The legacy shape: one INSERT per row.
function replaceStatements(rows,generation){
 return [[DELETE_SQL,[]],...rows.map(row=>[ROW_SQL+'(?,?,?,?,?,?)',[row.kind,row.sourceKey,row.payload,row.link,row.state,generation]])];
}
// The shape of a commit that also carries index units: rows packed by BOTH limits, at most SIXTEEN rows per INSERT (6 x 16 = 96 bound parameters, under the provider limit of 100) AND at most the supported
// statement size measured exactly as the budget does (bytesOf), so a record the legacy one-row shape accepted is never refused only because it shares a statement with others: a row that does not fit
// the running statement starts the next one, and a lone row keeps the legacy statement and the legacy verdict. The rows, their order and their generation are the same.
const ROWS_PER_INSERT=16;
function replaceStatementsPacked(rows,generation){
 const out=[[DELETE_SQL,[]]];
 let part=[];
 const emit=()=>{if(part.length)out.push([ROW_SQL+part.map(()=>'(?,?,?,?,?,?)').join(','),part.flatMap(row=>[row.kind,row.sourceKey,row.payload,row.link,row.state,generation])]);part=[];};
 for(const row of rows){
  const candidate=[...part,row];
  const sql=ROW_SQL+candidate.map(()=>'(?,?,?,?,?,?)').join(',');
  const params=candidate.flatMap(item=>[item.kind,item.sourceKey,item.payload,item.link,item.state,generation]);
  if(part.length&&(candidate.length>ROWS_PER_INSERT||bytesOf(sql,params)>OWNER_REVIEW_MAX_STATEMENT_BYTES))emit();
  part.push(row);
 }
 emit();
 return out;
}
const INDEX_REFUSALS={film_search_index_unplannable:'owner_review_too_large'};

async function publishMirror(db,bucket,document,generation){
 const mode='d1';
 const text=JSON.stringify(document);
 let current=await readAuthority(db);
 if(current.mode!==mode||current.generation!==generation)return {mirrored:false,authority:current};
 const object=await bucket.get(OWNER_REVIEWS_KEY);
 let saved=null;
 if(object&&current.mirrorEtag&&object.etag===current.mirrorEtag){
  let parsed;try{parsed=await object.json();}catch{parsed=undefined;}
  if(sameValue(ownerReviewDocument(parsed),document))saved={etag:object.etag};
 }
 if(!saved){
  current=await readAuthority(db);
  if(current.mode!==mode||current.generation!==generation)return {mirrored:false,authority:current};
  const onlyIf=current.mirrorEtag?{etagMatches:current.mirrorEtag}:object?{etagMatches:object.etag}:{etagDoesNotMatch:'*'};
  try{saved=await bucket.put(OWNER_REVIEWS_KEY,text,{...JSON_PUT,onlyIf});}
  catch{return {mirrored:false,authority:await readAuthority(db)};}
 }
 if(!saved?.etag)return {mirrored:false,authority:await readAuthority(db)};
 await db.prepare('UPDATE owner_review_authority SET mirror_generation=?, mirror_etag=? WHERE id=1 AND mode=? AND generation=?').bind(generation,saved.etag,mode,generation).run();
 return {mirrored:true,authority:await readAuthority(db)};
}

export async function commit(env,{expectedRevision=null,document}={}){
 const db=env?.DB;
 const gate=await readAuthority(env);
 if(gate.legacy)return null;
 if(gate.failClosed)return {ok:false,reason:'owner_review_unavailable'};
 const next=ownerReviewDocument(document);
 if(!next)return {ok:false,reason:'overlay_invalid'};
 if(gate.writes!=='open')return {ok:false,reason:'writes_held'};
 if(gate.mode==='d1'){
  if(expectedRevision!==revisionOf(gate.generation))return {ok:false,reason:'version_conflict'};
  if(entriesOf(next).length+3>OWNER_REVIEW_MAX_STATEMENTS)return {ok:false,reason:'owner_review_too_large'};
  const generation=gate.generation+1;
  const rows=await classifiedRows(db,next);
  // AIR-808 S3.6: the units of the Films whose owner evidence changes and their proofs; null while the static gate is closed (the legacy batch exactly). A typed refusal is an owner refusal, never a deferred reconcile.
  let index;
  try{index=await planOwnerIndexUnits(env,{assertSql,rows,generation});}
  catch(error){return {ok:false,reason:INDEX_REFUSALS[error?.code]||'owner_review_unavailable'};}
  const statements=[
   ['UPDATE owner_review_authority SET generation=? WHERE id=1 AND mode=\'d1\' AND writes=\'open\' AND generation=?',[generation,gate.generation]],
   [FENCE_SQL,[]],
   ...(index?index.proofs:[]),
   ...(index?replaceStatementsPacked(rows,generation):replaceStatements(rows,generation)),
   ...(index?index.units:[]),
  ];
  if(overBudget(statements))return {ok:false,reason:'owner_review_too_large'};
  try{await fenced(db,statements);}catch(error){return {ok:false,reason:error.code==='owner_review_cas'?'version_conflict':'commit_unknown'};}
  const after=await readAuthority(db);
  if(after.generation!==generation||after.mode!=='d1')return {ok:false,reason:'commit_unknown'};
  try{await publishMirror(db,env.BUCKET,next,generation);}catch{/* the rows are the authority; the mirror may lag */}
  return {ok:true,revision:revisionOf(generation),generation};
 }
 return {ok:false,reason:'owner_review_unavailable'};
}

// AIR-982 S6b (ADR 0270 decision 7): the owner `same` evidence of an owner MERGE and its REVOKE, through this writer and no other (the membership batch never writes `owner_review_entry`). Both read the current document under the fenced
// read, change only the links and decision entries of ONE decision and `commit` the result with the read revision as `expectedRevision`, so a concurrent owner write is a `version_conflict`, never a lost update. A link carries
// the decision it belongs to in its `reason` (`owner_merge:<decision id>`), so a revoke removes exactly the links of that decision and never a legacy link of the same pair.
export const OWNER_MERGE_REASON=id=>'owner_merge:'+id;
async function rewriteLinks(env,mutate){
 const snap=await readFenced(env);
 if(!snap.ok||snap.mode!=='d1')return {ok:false,reason:'owner_review_unavailable'};
 if(snap.writes!=='open')return {ok:false,reason:'writes_held'};
 const next=mutate(JSON.parse(JSON.stringify(snap.body)));

 if(next===false)return {ok:false,reason:'overlay_invalid'};
 if(next===null)return {ok:true,already:true,generation:snap.generation,revision:revisionOf(snap.generation)};
 const result=await commit(env,{expectedRevision:revisionOf(snap.generation),document:next});
 return result?.ok?{ok:true,already:false,generation:result.generation,revision:result.revision}:(result??{ok:false,reason:'owner_review_unavailable'});
}
// links: [[fromRecordId, toRecordId]]. Idempotent: a pair already stored under this decision writes nothing.
export function recordOwnerSameLinks(env,{decisionId,links,at}={}){
 if(typeof decisionId!=='string'||!decisionId||!Array.isArray(links)||!links.length||typeof at!=='string'||!at)return Promise.resolve({ok:false,reason:'overlay_invalid'});
 const reason=OWNER_MERGE_REASON(decisionId);
 return rewriteLinks(env,document=>{
  let changed=false;
  for(const [from,to] of links){
   if(typeof from!=='string'||typeof to!=='string'||!from.startsWith('person:')||!to.startsWith('person:')||from===to)return false;
   const entry=document.people[from]===undefined?{}:document.people[from];
   if(!plain(entry)||(entry.roleLinks!==undefined&&!Array.isArray(entry.roleLinks)))return false;
   const list=entry.roleLinks??[];
   if(list.some(link=>link&&link.id===to&&link.reason===reason))continue;
   document.people[from]={...entry,roleLinks:[...list,{id:to,at,reason}]};
   changed=true;
  }
  return changed?document:null;
 });
}
// REVOKE of one decision: its links are removed from every entry and its decision entries are marked `revoked` (history; a revoked entry authorizes nothing and is not evidence). Idempotent: nothing to remove and
// nothing to mark is `already`. It changes no membership.
export function revokeOwnerDecision(env,{decisionId,at}={}){
 if(typeof decisionId!=='string'||!decisionId||typeof at!=='string'||!at)return Promise.resolve({ok:false,reason:'overlay_invalid'});
 const reason=OWNER_MERGE_REASON(decisionId);
 return rewriteLinks(env,document=>{
  let changed=false;
  for(const [key,entry] of Object.entries(document.people)){
   if(!plain(entry))continue;
   let next=entry;
   if(Array.isArray(entry.roleLinks)&&entry.roleLinks.some(link=>link&&link.reason===reason)){next={...next,roleLinks:entry.roleLinks.filter(link=>!(link&&link.reason===reason))};changed=true;}
   if(Array.isArray(entry.decisions)&&entry.decisions.some(item=>item&&item.id===decisionId&&item.revoked!==true)){next={...next,decisions:entry.decisions.map(item=>item&&item.id===decisionId&&item.revoked!==true?{...item,revoked:true,revokedAt:at}:item)};changed=true;}
   document.people[key]=next;
  }
  return changed?document:null;
 });
}

export async function readBack(env){
 const gate=await readAuthority(env);
 if(gate.legacy)return null;
 if(gate.failClosed||gate.mode!=='d1')return {unavailable:true};
 const snap=await readFenced(env);
 if(!snap.ok||snap.mode!=='d1')return {unavailable:true};
 return {body:snap.body};
}

export async function loadSnapshotReviews(env){
 const gate=await readAuthority(env);
 if(gate.legacy)return null;
 if(gate.failClosed||gate.mode!=='d1')throw failed('owner_review_unavailable');
 const snap=await readFenced(env);
 if(!snap.ok||snap.mode!=='d1')throw failed('owner_review_unavailable');
 const version=revisionOf(snap.generation);
 return {present:true,version,etag:version,uploaded:null,body:snap.body,reused:false};
}

export async function loadForRead(env){
 const gate=await readAuthority(env);
 if(gate.failClosed)return {ok:false,unavailable:true,body:null,...(gate.temporary?{temporary:true}:{})};
 if(gate.legacy){
  let object;
  try{object=await env.BUCKET.get(OWNER_REVIEWS_KEY);}catch{return {ok:false,unavailable:true,body:null};}
  if(!object)return {ok:true,unavailable:false,body:null,mode:'standin'};
  try{return {ok:true,unavailable:false,body:await object.json(),mode:'standin'};}
  catch{return {ok:false,unavailable:true,body:null};}
 }
 const snap=await readFenced(env);
 if(!snap.ok||snap.mode!=='d1')return {ok:false,unavailable:true,body:null,...(snap.temporary?{temporary:true}:{})};
 return {ok:true,unavailable:false,body:snap.body,mode:'d1',revision:revisionOf(snap.generation)};
}

export function ownerText(entry){
 const localization=entry?.localization;
 return localization&&localization.status==='reviewed'&&localization.provenance?.authority==='owner'&&localization.value?localization.value:null;
}
function filmMatches(sourceKey,identityLink,filmId){
 if(identityLink&&identityLink===filmId)return true;
 if(filmId==='film:'+sourceKey)return true;
 const movie=/^tmdb_(\d+)$/.exec(sourceKey);
 return !!movie&&filmId==='film:tmdb:'+movie[1];
}
function personMatches(sourceKey,identityLink,personId){
 if(!personId)return false;
 if(identityLink&&identityLink===personId)return true;
 if(sourceKey===personId)return true;
 return sourceKey.startsWith('person:')&&personId===sourceKey;
}
export function overlayCatalogBody(body,document,links=[]){
 if(!body||typeof body!=='object')return body;
 const films=document?.films&&typeof document.films==='object'?document.films:{};
 const people=document?.people&&typeof document.people==='object'?document.people:{};
 const linkOf=new Map(links.map(row=>[row.kind+'\n'+row.sourceKey,row]));
 const filmValue=filmId=>{
  for(const [sourceKey,entry] of Object.entries(films)){
   const link=linkOf.get('film\n'+sourceKey);
   if(filmMatches(sourceKey,link?.identityLink||null,filmId)){const value=ownerText(entry);if(value)return value;}
  }
  return null;
 };
 const personValue=personId=>{
  for(const [sourceKey,entry] of Object.entries(people)){
   const link=linkOf.get('person\n'+sourceKey);
   if(personMatches(sourceKey,link?.identityLink||null,personId)){const value=ownerText(entry);if(value)return value;}
  }
  return null;
 };
 const next={...body};
 if(typeof next.id==='string'&&typeof next.title==='string'){const value=filmValue(next.id);if(value)next.title=value;}
 if(typeof next.id==='string'&&next.id.startsWith('person:')){const value=personValue(next.id);if(value)next.localName=value;}
 if(Array.isArray(next.credits))next.credits=next.credits.map(credit=>{const value=personValue(credit?.id);return value?{...credit,localName:value}:credit;});
 if(Array.isArray(next.films))next.films=next.films.map(film=>{const value=filmValue(film?.id);return value?{...film,title:value}:film;});
 if(Array.isArray(next.items))next.items=next.items.map(item=>{
  if(typeof item?.id==='string'&&item.id.startsWith('person:')){const value=personValue(item.id);return value?{...item,localName:value}:item;}
  if(typeof item?.id==='string'&&item.id.startsWith('film:')){const value=filmValue(item.id);return value?{...item,title:value}:item;}
  return item;
 });
 return next;
}

export async function readLinks(db){
 try{return (await many(db,'SELECT kind, source_key AS sourceKey, identity_link AS identityLink, identity_state AS identityState FROM owner_review_entry')).map(row=>({kind:row.kind,sourceKey:row.sourceKey,identityLink:row.identityLink??null,identityState:row.identityState}));}
 catch{return null;}
}

export async function overlayCatalogResponse(env,response){
 const gate=await readAuthority(env);
 if(gate.legacy)return response;
 if(gate.failClosed)return jsonUnavailable();
 if(!response||response.status!==200)return response;
 let body;
 try{body=await response.json();}catch{return response;}
 const snap=await readFenced(env);
 if(!snap.ok||snap.mode!=='d1')return jsonUnavailable();
 const document=snap.body,links=snap.links;
 const headers=new Headers(response.headers);
 headers.set('content-type','application/json; charset=utf-8');
 return new Response(JSON.stringify(overlayCatalogBody(body,document,links)),{status:200,headers});
}
function jsonUnavailable(){return new Response(JSON.stringify({error:'storage_unavailable',reason:'owner_review_unavailable'}),{status:503,headers:{'content-type':'application/json; charset=utf-8'}});}

function filmEntryFor(films,filmId){
 if(!filmId||!films)return null;
 if(films[filmId])return films[filmId];
 if(filmId.startsWith('film:')){
  const stored=filmId.slice('film:'.length);
  if(films[stored])return films[stored];
  if(stored.startsWith('tmdb:')){const key='tmdb_'+stored.slice('tmdb:'.length);if(films[key])return films[key];}
 }
 return null;
}
export function applyViewOverlay(view,document){
 const doc=ownerReviewDocument(document);
 if(!doc||!view)return view;
 for(const film of view.films||[]){
  const entry=filmEntryFor(doc.films,film?.id);
  if(!ownerText(entry))continue;
  film.localization=entry.localization;
  if(Array.isArray(entry.aliases))film.aliases=entry.aliases;
  if(Array.isArray(entry.localizationConflicts))film.localizationConflicts=entry.localizationConflicts;
  if(Array.isArray(entry.titleReviews))film.titleReviews=entry.titleReviews;
 }
 for(const person of view.people||[]){
  const entry=person?.id?doc.people[person.id]||null:null;
  if(!ownerText(entry))continue;
  person.localization=entry.localization;
  if(Array.isArray(entry.aliases))person.aliases=entry.aliases;
  if(Array.isArray(entry.localizationConflicts))person.localizationConflicts=entry.localizationConflicts;
  if(Array.isArray(entry.nameReviews))person.nameReviews=entry.nameReviews;
  if(Array.isArray(entry.roleLinks))person.roleLinks=entry.roleLinks;
 }
 return view;
}
export function stampLocalized(data,document){
 const doc=ownerReviewDocument(document);
 if(!doc)return data;
 const films=doc.films;
 for(const film of data?.films||[]){
  const entry=films[String(film.id)];
  if(!entry)continue;
  const value=ownerText(entry);
  const extra=(entry.aliases||[]).map(alias=>alias&&alias.value).filter(Boolean);
  if(value){
   const kept=extra.filter(alias=>alias!==value);
   const previous=[...(film.aliases||[]),film.title,film.titleRu,film.original,...kept].filter(alias=>alias&&alias!==value);
   film.aliases=[...new Set(previous)];
   film.title=value;film.titleRu=value;film.titleStatus='reviewed';film.titleAuthority='owner';film.titleSources=['owner'];
  }else if(extra.length)film.aliases=[...new Set([...(film.aliases||[]),...extra])];
 }
 const people=doc.people;
 const visit=person=>{
  if(!person||typeof person.id!=='string')return;
  const record=people['person:'+person.id]||people[person.id]||null;
  if(!record)return;
  const value=ownerText(record);
  if(value){
   const previous=[person.name,person.original,...(person.aliases||[]),...(record.aliases||[]).map(alias=>alias?.value)].filter(item=>item&&item!==value);
   person.name=value;person.nameStatus='reviewed';person.nameAuthority='owner';person.nameSource='owner';person.aliases=[...new Set(previous)];
   return;
  }
  const extra=(record.aliases||[]).map(alias=>alias&&alias.value).filter(item=>item&&item!==person.name);
  if(extra.length)person.aliases=[...new Set([...(person.aliases||[]),...extra])];
 };
 for(const film of data?.films||[])for(const person of [...(film.directors||[]),...(film.actors||[])])visit(person);
 for(const key of ['actors','directors'])for(const person of data?.people?.[key]||[])visit(person);
 return data;
}
