// ADR 0084, ADR 0162. Diary facts, confirmed ratings, the ratings run and the
// removal queue are D1-owned, and the domain is served only while
// ratings_domain_authority is mode d1 with cutover open. A marker in mode r2
// (the migration's inserted value) or a missing or invalid marker fails closed;
// so does mode d1 with cutover held, for readers as well as writers, so no
// reader falls back to stale R2 copies. Some but not all of these tables fails
// closed. With RATINGS_DB_REQUIRED=on (production) a missing binding, schema or
// domain tables fails closed too; without it (local development and the test
// harness, the domain's explicit stand-in) the domain is not installed and the
// callers keep the R2 objects. Mode d1 with cutover open does not fall back to R2. The view index in R2 is not a rating source
// once that marker is open: watched, actualRating and watchlist of the given index are dropped, and after the Stage A flip they
// come from `personal_fact`. This module holds no documents of its own (AIR-1039): every owned key is answered by its Stage B or
// Stage C relational route; a fact key of a flipped, open Stage A reads as an absent document and refuses writes; any other
// owned key without a route answer fails closed. Archive ZIP bytes, HTML snapshots, verified-films and owner-action receipts stay in R2.
// This module imports only the removal condition (ADR 0311: the overlays leave a removed Film out). The Worker bundle wraps it.
import {notRemoved,removalAware} from './film-removal-sql.js';

export const CONTRACT=10;
// Keyset pages, same bound as the prediction overlay: D1 `.all()` without LIMIT is not a complete table.
export const RATINGS_OVERLAY_PAGE=300;
export const RATINGS_OVERLAY_ROWS=20000;
// AIR-1039: the domain is its marker and its CAS row.
const TABLES=['ratings_domain_authority','ratings_domain_cas'];
const EXACT=new Set([
 'letterboxd/facts/links.json',
 'letterboxd/facts/conflicts.json',
 'letterboxd/diary/history.json',
 'letterboxd/diary/state.json',
 'letterboxd/ratings/run.json',
 'letterboxd/ratings/migration.json',
 // AIR-347 / ADR 0089: the executor mode and epoch (written only by the owner's mode switch) and the executor's control record.
 'letterboxd/ratings/executor.json',
 'letterboxd/ratings/orchestration.json',
 'enrichment/removal-rating-lookups.json',
]);

// The Personal slice of each owned document key (ADR 0246 decision 6.2(b)): A facts, B Diary history/cursor/removal queue, C control and import documents.
const SLICE_BY_KEY={
 'letterboxd/facts/links.json':'A',
 'letterboxd/facts/conflicts.json':'A',
 'letterboxd/diary/history.json':'B',
 'letterboxd/diary/state.json':'B',
 'letterboxd/ratings/run.json':'C',
 'letterboxd/ratings/migration.json':'C',
 'letterboxd/ratings/executor.json':'C',
 'letterboxd/ratings/orchestration.json':'C',
 'enrichment/removal-rating-lookups.json':'B',
};
export function sliceStageOfKey(key,admission=false){
 if(admission===true)return 'C';
 if(typeof key!=='string')return null;
 if(Object.hasOwn(SLICE_BY_KEY,key))return SLICE_BY_KEY[key];
 if(key==='letterboxd/facts/scans/diary-identity.json')return 'C';
 if(key.startsWith('letterboxd/facts/films/')&&key.endsWith('.json')&&key.length<240)return 'A';
 if(key.startsWith('letterboxd/facts/scans/')&&key.endsWith('.json')&&key.length<240)return 'A';
 return null;
}
// AIR-905 / ADR 0246 G5: true once Stage A is open at its flip generation; `personal_fact` serves the personal facts.
// AIR-996: false only when no flip is recorded. A marker that cannot be read, or a recorded flip that is not open, is a typed refusal.
async function stageAOpen(db){
 if(!db)return false;
 let row;
 try{
  const present=await many(db,"SELECT name FROM sqlite_master WHERE type='table' AND name='personal_stage'");
  if(!present.length)return false;
  row=await one(db,"SELECT state,generation,flip_generation AS flip FROM personal_stage WHERE stage='A'");
 }catch(error){throw failed('ratings_domain_unavailable',error);}
 if(!row||row.flip==null)return false;
 if(row.state!=='open'||Number(row.generation)!==Number(row.flip))throw failed('ratings_domain_unavailable');
 return true;
}
function stripPersonalFields(item){
 const copy=item&&typeof item==='object'&&!Array.isArray(item)?{...item}:{};
 delete copy.actualRating;delete copy.watched;delete copy.watchlist;
 return copy;
}


export function ratingsMutableKey(key){
 if(typeof key!=='string'||!key||key.includes('..')||key.startsWith('/'))return false;
 if(EXACT.has(key))return true;
 if(key.startsWith('letterboxd/facts/films/')&&key.endsWith('.json')&&key.length<240)return true;
 if(key.startsWith('letterboxd/facts/scans/')&&key.endsWith('.json')&&key.length<240)return true;
 return false;
}

// ADR 0222: the Letterboxd import coordination documents (rated candidates, inferred chunk intent, receipt and candidates result) are owned ONLY under an explicit `admission` option, which a caller passes
// only after it read marker `d1` of `letterboxd_admission_authority` (and asserts that marker in the same batch). They are deliberately NOT in `ratingsMutableKey`, so no existing Ratings route changes.
const ADMISSION_DOCUMENT=/^letterboxd\/imports\/(?:documents-manifest\.json|[0-9a-f]{64}\/(?:rated-candidates\.json|chunks\/[0-9]{1,6}\.(?:intent|receipt|candidates)\.json))$/;
// Concrete bound, in BYTES of the JSON of one import coordination document: a larger one is refused, never truncated.
export const ADMISSION_DOCUMENT_BYTES=4000000;
export function admissionDocumentKey(key){return typeof key==='string'&&key.length<240&&ADMISSION_DOCUMENT.test(key);}
function ownsKey(key,admission){return admission===true?admissionDocumentKey(key):ratingsMutableKey(key);}
function failed(code,cause){const error=new Error(code);error.code=code;if(cause)error.cause=cause;return error;}
function binding(db){return typeof db?.prepare==='function';}
function database(env){return env&&typeof env.prepare==='function'?env:env?.DB;}
function clone(value){return value==null?value:JSON.parse(JSON.stringify(value));}
async function one(db,sql,params=[]){
 if(binding(db))return (await db.prepare(sql).bind(...params).first())??null;
 return (await db.get(sql,params))??null;
}
async function many(db,sql,params=[]){
 if(binding(db))return (await db.prepare(sql).bind(...params).all()).results||[];
 return (await db.all(sql,params))||[];
}
async function fenced(db,statements){
 if(typeof db.batch!=='function')throw failed('ratings_domain_unavailable');
 if(statements.some(([,params])=>params.length>100))throw failed('ratings_domain_unavailable');
 const prepared=statements.map(([sql,params])=>db.prepare(sql).bind(...params));
 try{await db.batch(prepared);}
 catch(error){
  const message=String(error?.message||error);
  if(/CHECK constraint failed/i.test(message))throw failed('ratings_domain_fence',error);
  throw failed('ratings_domain_unavailable',error);
 }
}
function idle(version,bindingPresent){
 return {mode:'r2',cutover:null,tables:false,version,ready:false,binding:bindingPresent,generation:0};
}
export async function readRatingsAuthority(db,env){
 if(db==null){
  if(env?.RATINGS_DB_REQUIRED==='on')throw failed('ratings_domain_unavailable');
  return idle(null,false);
 }
 let version;
 try{version=(await one(db,'SELECT version FROM schema_contract WHERE id=1'))?.version??null;}
 catch(error){
  if(/no such table/i.test(String(error?.message||error))){
   if(env?.RATINGS_DB_REQUIRED==='on')throw failed('ratings_domain_unavailable');
   return idle(null,true);
  }
  throw failed('ratings_domain_unavailable',error);
 }
 if(version==null){
  if(env?.RATINGS_DB_REQUIRED==='on')throw failed('ratings_domain_unavailable');
  return idle(null,true);
 }
 let names;
 try{names=(await many(db,"SELECT name FROM sqlite_master WHERE type='table' AND name IN ("+TABLES.map(name=>"'"+name+"'").join(',')+")")).map(row=>row.name);}
 catch(error){throw failed('ratings_domain_unavailable',error);}
 const present=TABLES.filter(name=>names.includes(name)).length;
 if(present===0){
  if(env?.RATINGS_DB_REQUIRED==='on')throw failed('ratings_domain_unavailable');
  return idle(Number(version),true);
 }
 if(present!==TABLES.length||Number(version)<CONTRACT)throw failed('ratings_domain_unavailable');
 let row;
 try{row=await one(db,"SELECT mode, cutover, generation FROM ratings_domain_authority WHERE id=1");}
 catch(error){throw failed('ratings_domain_unavailable',error);}
 // ADR 0162: only mode d1 is served; a marker left in or restored to mode r2 is refused.
 if(!row||row.mode!=='d1'||(row.cutover!=='open'&&row.cutover!=='held'))throw failed('ratings_domain_unavailable');
 const generation=Number(row.generation);
 return {mode:row.mode,cutover:row.cutover,tables:true,version:Number(version),ready:row.mode==='d1'&&row.cutover==='open',binding:true,generation};
}

export async function ratingsReady(env){
 return (await readRatingsAuthority(database(env),env)).ready===true;
}

// The generation the ZIP preview fences. A broken marker is an error, not an R2 fallback.
export async function ratingsGate(env){
 try{
  const authority=await readRatingsAuthority(database(env),env);
  return {ready:authority.ready===true,generation:authority.ready?authority.generation:null,error:false,held:authority.tables===true&&authority.ready!==true};
 }catch{return {ready:false,generation:null,error:true,held:false};}
}

async function requireOpen(env){
 const db=database(env);
 const authority=await readRatingsAuthority(db,env);
 if(authority.tables&&!authority.ready)throw failed('ratings_domain_not_authoritative');
 if(!authority.tables)return {authority,db,open:false};
 return {authority,db,open:true};
}

function stageC(){return typeof PersonalStageC!=='undefined'?PersonalStageC:null;}
function stageB(){return typeof PersonalStageB!=='undefined'?PersonalStageB:null;}
async function stageCRead(env,key,admission){
 const route=stageC();
 if(!route||typeof route.readOwned!=='function')return null;
 const owned=await route.readOwned(env,key,{admission});
 return owned&&owned.handled?owned:null;
}
// AIR-1039: after a recorded Stage A flip the fact keys have no document and no writer: a read answers an absent document
// (a recorded flip that is not open refuses). Any other owned key that its route did not answer fails closed.
const ABSENT=Object.freeze({value:null,etag:null,parts:0});
async function unrouted(env,key,admission){
 if(sliceStageOfKey(key,admission)==='A'&&await stageAOpen(database(env)))return ABSENT;
 throw failed('ratings_domain_unavailable');
}
async function stageBRead(env,key){
 const route=stageB();
 if(!route||typeof route.readOwned!=='function')return null;
 const owned=await route.readOwned(env,key);
 return owned&&owned.handled?owned:null;
}

export async function readOwned(env,key,{admission=false}={}){
 if(!ownsKey(key,admission))return {owned:false};
 const db=database(env);
 const authority=await readRatingsAuthority(db,env);
 // A held marker is not authority and is not a reason to read R2 (ADR 0162); an uninstalled domain is the local stand-in.
 if(authority.tables&&!authority.ready)throw failed('ratings_domain_not_authoritative');
 if(!authority.ready)return {owned:false};
 const routedB=await stageBRead(env,key);
 if(routedB)return {owned:true,value:routedB.value,etag:routedB.etag};
 const routed=await stageCRead(env,key,admission);
 if(routed)return {owned:true,value:routed.value,etag:routed.etag};
 const absent=await unrouted(env,key,admission);
 return {owned:true,value:absent.value,etag:absent.etag};
}

// AIR-673 / ADR 0217 decision 5b: a POSITIVE observation of an owned document, with the exact fence of the parts read (`{key, parts, etag}`; zero parts for a proven absent document). Read only. {owned:false} outside the `d1` domain.
export async function observeOwned(env,key,{admission=false}={}){
 if(!ownsKey(key,admission))return {owned:false};
 const db=database(env);
 const authority=await readRatingsAuthority(db,env);
 if(authority.tables&&!authority.ready)throw failed('ratings_domain_not_authoritative');
 if(!authority.ready)return {owned:false};
 const routeB=stageB();
 if(routeB&&typeof routeB.observeOwned==='function'){
  const observed=await routeB.observeOwned(env,key);
  if(observed&&observed.handled)return {owned:true,value:observed.value,fence:observed.fence};
 }
 const route=stageC();
 if(route&&typeof route.observeOwned==='function'){
  const observed=await route.observeOwned(env,key,{admission});
  if(observed&&observed.handled)return {owned:true,value:observed.value,fence:observed.fence};
 }
 const absent=await unrouted(env,key,admission);
 return {owned:true,value:absent.value,fence:{key,parts:absent.parts,etag:absent.etag}};
}

export async function routeRead(env,key){
 const owned=await readOwned(env,key);
 if(!owned.owned)return {handled:false};
 return {handled:true,value:owned.value};
}

// AIR-347 / ADR 0089 decision 2a. An executor's env carries `ratingsFence: {key, etag}`: the executor mode record and the
// etag it had when the step was admitted. Every authoritative commit made through such an env asserts in its own batch that
// the record is unchanged (the Stage C route), so a commit from a stale epoch or mode is refused with the data.
// AIR-599 (fifth and sixth review of PR #1009): an env may carry `effectGuard: {sql, params}`, the check reservation of a Letterboxd identity effect (built by `LetterboxdFacts.reservationGuard`: a boolean over the
// Stage C check row). Every Ratings commit made through it asserts that in its own batch, so an effect whose reservation was released, taken over or voided by an owner action
// is refused at commit, not merely not started. Internal code only, never request input.
function effectGuardStatements(env){
 const guard=env?.effectGuard;
 if(guard===undefined||guard===null)return [];
 if(typeof PersonalGuards==='undefined'||guard.sql!==PersonalGuards.RESERVATION_ROWS_SQL||!Array.isArray(guard.params)||guard.params.length!==1)throw failed('ratings_domain_fence');
 return [[PersonalGuards.RESERVATION_ROWS_WRAPPER,guard.params]];
}
// ADR 0222 / PR #1018 review: an env may carry `admissionGuards`, the operation-history assertions (`guard.statement` of the Letterboxd admission coordinator) of the identity the caller observed. Every Ratings commit made through it
// asserts them in its own batch, so an irreversible effect (a link, a fact, a claim) planned against a history that has since moved is refused whole, never half done. Internal code only, never request input; only that
// exact assertion shape is accepted.
// AIR-672 / ADR 0217 decision 5b: the same carrier also accepts, and only in its exact shape, the OWNED-ATTEMPT assertion of `ownedAttemptCondition` (the receipt of the key is `pending` with this request id and attempt, and its window has not passed AT THE TIME THE DATABASE EXECUTES the batch).
const ADMISSION_GUARD=/^INSERT INTO film_person_cas \(id,ok\) VALUES \(1,\(SELECT CASE WHEN EXISTS \(SELECT 1 FROM film_person_cas WHERE id=1\) AND (?:\(\(SELECT COUNT\(\*\) FROM canonical_write_receipt WHERE origin=\? AND operation_key=\?\)=\? AND |\(EXISTS \(SELECT 1 FROM canonical_write_receipt WHERE origin=\? AND operation_key=\? AND request_id=\? AND state='pending' AND attempts=\? AND next_attempt_at>strftime\('%Y-%m-%dT%H:%M:%fZ','now'\)\)\) THEN 1 ELSE 0 END\)\) ON CONFLICT\(id\) DO UPDATE SET ok=excluded\.ok$)/;
function admissionGuardStatements(env){
 const list=env?.admissionGuards;
 if(list===undefined||list===null)return [];
 if(!Array.isArray(list)||list.length>64)throw failed('ratings_domain_fence');
 return list.map(entry=>{
  // AIR-672: an item may be a function, called each time a batch is built, so a deadline is compared with the time of the effect and not with a time frozen earlier.
  const item=typeof entry==='function'?entry():entry;
  if(!Array.isArray(item)||typeof item[0]!=='string'||!ADMISSION_GUARD.test(item[0])||!Array.isArray(item[1])||item[1].length>100)throw failed('ratings_domain_fence');
  return [item[0],item[1]];
 });
}
async function resolvedEpochFence(env){
 const fence=env?.ratingsFence;
 const route=stageC();
 let epoch=[];
 if(fence){
  // AIR-570 / ADR 0186: the Letterboxd Sync fences its Diary writes with its own mode epoch: a caller-supplied guard statement (a [sql, params] pair that trips a CHECK when the epoch no longer holds) rides in the same batch.
  if(fence.guard!==undefined){
   if(!Array.isArray(fence.guard)||typeof fence.guard[0]!=='string'||!Array.isArray(fence.guard[1]))throw failed('ratings_domain_fence');
   epoch=[fence.guard];
  }else{
   const moved=route&&typeof route.executorFenceStatements==='function'?await route.executorFenceStatements(env,fence):null;
   epoch=[...(moved??executorRefused(fence)),...revisionStatements(fence)];
  }
 }
 return [...epoch,...effectGuardStatements(env),...admissionGuardStatements(env)];
}
// An executor fence the Stage C route did not answer names a record that does not exist: the batch is refused whole (ok=0 trips the CHECK).
function executorRefused(fence){
 if(typeof fence.key!=='string'||!(fence.etag===null||(typeof fence.etag==='string'&&fence.etag)))throw failed('ratings_domain_fence');
 return [['UPDATE ratings_domain_cas SET ok=0 WHERE id=1',[]]];
}
// AIR-571 D: the Letterboxd mode revision the admission saw. A close, completion or abort of the Letterboxd mode after the admission rejects this commit, so an already admitted legacy request cannot write over the new owner.
function revisionStatements(fence){
 if(fence.letterboxdRevision===undefined)return [];
 if(!Number.isInteger(fence.letterboxdRevision))throw failed('ratings_domain_fence');
 // Both the revision AND the mode: the row is still the `external` one that was read (an absent row only for the initial default, revision 0).
 return [["UPDATE ratings_domain_cas SET ok=CASE WHEN COALESCE((SELECT revision FROM letterboxd_sync_mode WHERE id=1),0)=? AND (NOT EXISTS (SELECT 1 FROM letterboxd_sync_mode WHERE id=1) OR (SELECT mode FROM letterboxd_sync_mode WHERE id=1)='external')"+(fence.watchlistGuard===true?" AND (COALESCE((SELECT epoch FROM letterboxd_sync_mode WHERE id=1),0)=0 OR (SELECT COUNT(*) FROM watchlist_authority WHERE id=1 AND mode='epg' AND writes='open')=1)":"")+" THEN 1 ELSE 0 END WHERE id=1",[fence.letterboxdRevision]]];
}

// `saved` keeps its meaning for every caller (the stored etag, or null). AIR-559 adds an explicit, backward-compatible account of WHY it is null, for a caller that must not
// confuse a rollback with a write: `refused: true` when a fence or guard of the batch did not hold (the batch rolled back, nothing was written), `committed: true`
// when the batch committed but the read-back found another etag (a later write replaced it; the write happened).
export async function putOwned(env,key,previousEtag,value,{extra=[],admission=false}={}){
 if(!ownsKey(key,admission))return {owned:false};
 const gate=await requireOpen(env);
 if(!gate.open)return {owned:false};
 if(admission===true&&new TextEncoder().encode(JSON.stringify(value)).length>ADMISSION_DOCUMENT_BYTES)throw failed('admission_document_too_large');
 const routeB=stageB();
 if(routeB&&typeof routeB.putOwned==='function'){
  const routed=await routeB.putOwned(env,key,previousEtag,value,{extra,guards:await resolvedEpochFence(env)});
  if(routed&&routed.handled)return {owned:true,saved:routed.saved??null,...(routed.refused?{refused:true}:{}),...(routed.committed?{committed:true}:{})};
 }
 const route=stageC();
 if(route&&typeof route.putOwned==='function'){
  const routed=await route.putOwned(env,key,previousEtag,value,{extra,admission,guards:await resolvedEpochFence(env)});
  if(routed&&routed.handled)return {owned:true,saved:routed.saved??null,...(routed.refused?{refused:true}:{}),...(routed.committed?{committed:true}:{})};
 }
 return {owned:true,saved:null,refused:true};
}

// AIR-599 (review of PR #1009): `extra` is a list of caller [sql, params] statements that ride in the SAME batch as the document write (and are rolled back with it), for a write that must be atomic with another D1 table.
export async function casOwned(env,key,empty,apply,{extra:callerExtra=[],admission=false}={}){
 if(!ownsKey(key,admission))return {owned:false};
 const gate=await requireOpen(env);
 if(!gate.open)return {owned:false};
 for(let attempt=0;attempt<5;attempt++){
  const current=await readOwned(env,key,{admission});
  if(!current.owned)throw failed('ratings_domain_not_authoritative');
  const base=current.value??clone(empty);
  const next=await apply(clone(base),current.etag);
  if(next==null)return {owned:true,result:{value:base,changed:false}};
  const saved=await putOwned(env,key,current.etag,next,{extra:callerExtra,admission});
  if(!saved.owned)throw failed('ratings_domain_not_authoritative');
  if(saved.saved)return {owned:true,result:{value:next,changed:true}};
  // A refused batch whose document did not move was refused by an operation-history assertion: retrying cannot help, the caller replans (only for a caller that passed such assertions).
  if(saved.refused&&Array.isArray(env?.admissionGuards)&&env.admissionGuards.length){
   const after=await readOwned(env,key,{admission});
   if((after.etag??null)===(current.etag??null))throw failed('ratings_domain_fence');
  }
 }
 throw failed('write_contention');
}

// AIR-1039: the `ratings_view` projection is retired. The D1 domain owns the projection and there is nothing to write: the answer only tells
// the facts pipeline that no other projection applies. A recorded Stage A flip that is not open still refuses the writer. The personal facts are read from `personal_fact`.
export async function projectView(env){
 const gate=await requireOpen(env);
 if(gate.open)await stageAOpen(gate.db).catch(error=>{throw failed('ratings_domain_fence',error);});
 return {owned:gate.open,changed:0};
}

const PERSONAL_FACT_IDS_SQL="SELECT DISTINCT film_id FROM personal_fact WHERE film_id>? AND ((kind='watched' AND CAST(value AS INTEGER)=1) OR (kind='rating' AND value IS NOT NULL)) AND "+notRemoved('personal_fact.film_id')+" ORDER BY film_id LIMIT ?";
async function overlayFactViewFromPersonal(db,index){
 const next={...(index&&typeof index==='object'&&!Array.isArray(index)?index:{})};
 let after='',total=0;
 for(;;){
  const page=await removalAware(sql=>many(db,sql(PERSONAL_FACT_IDS_SQL),[after,RATINGS_OVERLAY_PAGE]));
  total+=page.length;
  if(total>RATINGS_OVERLAY_ROWS)throw failed('ratings_domain_unavailable');
  if(!page.length)return next;
  const ids=page.map(row=>row.film_id);
  // AIR-993: the page (300 ids) is one JSON parameter. One bound variable per id crossed D1's 100-parameter limit, so the footer index failed on every read.
  const idList=JSON.stringify(ids);
  const facts=await many(db,"SELECT film_id, kind, value FROM personal_fact WHERE film_id IN (SELECT value FROM json_each(?)) AND kind IN ('watched','rating')",[idList]);
  const claims=await many(db,"SELECT film_id, scheme, value FROM film_external_id WHERE trusted=1 AND conflicting=0 AND scheme IN ('tmdb','letterboxd') AND film_id IN (SELECT value FROM json_each(?))",[idList]);
  const byFilm=new Map();
  for(const row of facts){
   const item=byFilm.get(row.film_id)||{watched:undefined,actualRating:undefined};
   if(row.kind==='watched'&&(Number(row.value)===1||Number(row.value)===0))item.watched=Number(row.value)===1;
   if(row.kind==='rating'&&row.value!=null)item.actualRating=Number(row.value);
   byFilm.set(row.film_id,item);
  }
  for(const claim of claims){
   const item=byFilm.get(claim.film_id);
   if(!item)continue;
   const alias=claim.scheme==='tmdb'?'tmdb_'+claim.value:claim.value;
   const copy={...(next[alias]||{})};
   if(item.watched===true||item.watched===false)copy.watched=item.watched;else delete copy.watched;
   if(item.actualRating!=null)copy.actualRating=item.actualRating;else delete copy.actualRating;
   delete copy.watchlist;
   next[alias]=copy;
  }
  if(page.length<RATINGS_OVERLAY_PAGE)return next;
  after=page[page.length-1].film_id;
 }
}
export async function overlayFactView(env,index){
 const db=database(env);
 const authority=await readRatingsAuthority(db,env);
 if(authority.tables&&!authority.ready)throw failed('ratings_domain_not_authoritative');
 if(!authority.ready)return index;
 return await stageAOpen(db)?overlayFactViewFromPersonal(db,index):index;
}
// AIR-891: `overlayFactView` for the given public keys only (the enrichment view at the `film_id` route), in ONE set-based statement. The same facts and gates: a Film counts only when it is watched or rated, and
// a key is a trusted, non-conflicting `tmdb_<n>` or Letterboxd claim of it.
const PERSONAL_FACTS_OF_KEYS_SQL=['tmdb','letterboxd'].map(scheme=>`SELECT e.film_id,e.scheme,e.value AS claim,p.kind,p.value FROM json_each(?) k CROSS JOIN film_external_id e ON e.scheme='${scheme}' AND e.value=k.value AND e.trusted=1 AND e.conflicting=0 CROSS JOIN personal_fact p ON p.film_id=e.film_id AND p.kind IN ('watched','rating') WHERE ${notRemoved('p.film_id')}`).join(' UNION ALL ');
export async function factViewOfKeys(env,index,keys){
 const db=database(env);
 const authority=await readRatingsAuthority(db,env);
 if(authority.tables&&!authority.ready)throw failed('ratings_domain_not_authoritative');
 if(!authority.ready||!await stageAOpen(db))return index;
 const tmdb=[],lids=[];
 for(const key of new Set(keys)){const match=/^tmdb_(.+)$/.exec(key);if(match)tmdb.push(match[1]);else lids.push(key);}
 const byClaim=new Map();
 for(const row of await removalAware(sql=>many(db,sql(PERSONAL_FACTS_OF_KEYS_SQL),[JSON.stringify(tmdb),JSON.stringify(lids)]))){
  const alias=row.scheme==='tmdb'?'tmdb_'+row.claim:row.claim;
  const item=byClaim.get(alias)||{watched:undefined,actualRating:undefined,consumed:false};
  if(row.kind==='watched'&&(Number(row.value)===1||Number(row.value)===0)){item.watched=Number(row.value)===1;item.consumed||=item.watched;}
  if(row.kind==='rating'&&row.value!=null){item.actualRating=Number(row.value);item.consumed=true;}
  byClaim.set(alias,item);
 }
 const next={...(index||{})};
 for(const [alias,item] of byClaim){
  if(!item.consumed)continue;
  const copy={...(next[alias]||{})};
  if(item.watched===true||item.watched===false)copy.watched=item.watched;else delete copy.watched;
  if(item.actualRating!=null)copy.actualRating=item.actualRating;else delete copy.actualRating;
  delete copy.watchlist;
  next[alias]=copy;
 }
 return next;
}
export async function overlayView(env,index){
 const db=database(env);
 const authority=await readRatingsAuthority(db,env);
 // ADR 0162: a held cutover refuses instead of serving the R2 view index's facts; only the uninstalled local domain keeps them.
 if(authority.tables&&!authority.ready)throw failed('ratings_domain_not_authoritative');
 if(!authority.ready)return index;
 const base=index&&typeof index==='object'&&!Array.isArray(index)?index:{};
 const next={};
 for(const [id,item] of Object.entries(base))next[id]=stripPersonalFields(item);
 await stageAOpen(db);
 return next;
}

// AIR-475: the given ids of `base` with their personal fields dropped (D1 is the only source while the domain is d1 and open; a caller lays the `personal_fact` answer over them), `base` unchanged for the
// uninstalled local domain, and a refusal for a held cutover, any other marker (ADR 0162) or a recorded Stage A flip that is not open. Nothing is read per id and nothing is written.
// `shared` (optional, one request's loop over chunks of ids): the authority verdict and the Stage A probe are read once by the first chunk and reused by the following ones, instead of
// several extra D1 invocations per chunk (the Finds overlay of an 11,000-id catalog read them about 144 times and exceeded D1's 1,000 invocations per request). A default parameter keeps `length` 3.
export async function viewItems(env,ids,base,shared={}){
 const db=database(env);
 const authority=await (shared.authority??=readRatingsAuthority(db,env));
 if(authority.tables&&!authority.ready)throw failed('ratings_domain_not_authoritative');
 if(!authority.ready)return base;
 const list=[...new Set(ids)].filter(id=>typeof id==='string'&&id);
 if(!list.length)return base;
 const next={...(base||{})};
 for(const id of list)next[id]=stripPersonalFields(next[id]);
 await (shared.stageA??=stageAOpen(db));
 return next;
}

// ADR 0222: the archives that have a candidate document, from D1, bounded (one SELECT of keys, no bodies). `truncated` is partial, never a complete listing.
export async function listAdmissionArchives(env,limit){
 const db=database(env);
 const authority=await readRatingsAuthority(db,env);
 if(!authority.tables||!authority.ready)throw failed('ratings_domain_not_authoritative');
 const route=stageC();
 if(route&&typeof route.listAdmissionArchives==='function'){
  const listed=await route.listAdmissionArchives(env,limit);
  if(listed&&listed.handled)return {shas:listed.shas,truncated:listed.truncated};
 }
 throw failed('ratings_domain_unavailable');
}
export function ratingsRunActivity(value,now){
 if(!value)return 'absent';
 return value.state==='running'&&Date.parse(value.lease?.expiresAt)>now?'active':'idle';
}

// Read-only operator diagnostic (the production status command): it also reads the run lease of a held cutover, so an operator can see it.
// It is not a serving path and never falls back to R2 for a domain whose tables exist.
export async function readRatingsRun(env){
 const db=database(env);
 const authority=await readRatingsAuthority(db,env);
 if(!authority.tables||authority.mode!=='d1')return {source:'r2',value:null,generation:authority.generation||0};
 const route=stageC();
 if(route&&typeof route.readRunState==='function')return {source:'d1',value:(await route.readRunState(env)).value,generation:authority.generation};
 throw failed('ratings_domain_unavailable');
}
