// AIR-923 (ADR 0245 node P8, gap G3, offline and dormant). The bounded loader of the LEGACY prediction holders: it turns the existing legacy authority (D1 tables prediction_pointer, prediction_lineage and
// prediction_fingerprint, the immutable R2 bodies they reference, the retry records inside the queue document and the recovery revision and intents) into the input of the P4 comparator
// (`reconcileHolders` / `reconcileCorpus` of src/film-prediction-reconciler.js). Nothing in the Worker, the runner, a route, a script or a tool imports this file (tests/prediction-legacy-holder-loader.mjs
// proves it by import closure) and it performs NO production read by itself: the database handle, the object reader, the identity resolver and the compatibility rule are INJECTED by a caller that holds
// the owner authorization of the operation (AIR-926). It never writes, renames, deletes, retries, enables or fences anything.
//
// Contract:
//  * Inventory by HISTORICAL KEY, bounded keyset: one page is `pageKeys` distinct keys of the three tables (`key > after ORDER BY key LIMIT n`), then the rows of those keys (and of the other spellings of
//    their Films) with a row budget per statement. Never a scan of a collection document and never a read per Film of the whole collection. The pass resumes from `cursor`; a holdpoint (`maxPages`) or a
//    refused budget stops it with a typed status and nothing is lost: the keys before the cursor were handed over, the keys after it are untouched.
//  * Source ref and canonical target are separate. A historical key is only a source reference. Attribution to ONE canonical `film.id` is whatever the injected `resolve(key)` proves (redirect-aware, a typed
//    fence otherwise); a fenced key becomes its own item (`film: null`) that P4 reports as fenced and never reconciles. `spellingsOf(filmId)` names the other keys of a proven Film so one item carries ALL its
//    holders; the Film is handed over exactly once, at its smallest key that has rows, and every other spelling is counted as deferred to that owner.
//  * Immutable bodies by key, digest verified. A prediction body is read at the row's `r2_key` and accepted only when the digest of its canonical JSON equals `content_sha256` (the same canonical identity as the
//    P4 `versionIdOfPayload`, asserted by the test). A missing, unparseable, oversized or mismatching body never becomes a payload: the version is handed over as a typed STUB (no payload, no proof, no compatibility
//    fact) so P4 keeps it as unproven evidence and the Film `unavailable`; nothing is chosen, repaired or skipped silently.
//  * Occurrence provenance is what was OBSERVED. The legacy fingerprint row is one row per key, overwritten in place: it is exactly ONE generation occurrence (basis `unknown_legacy`, `produced` unknown, the
//    row's own stamps). An older generation exists only when its immutable content body is still retained under the fingerprint key (verified by its content hash) or when an injected `retained` hook supplies
//    verified journal evidence; otherwise the version bound to it keeps `boundGeneration: null` (P4: `missing_generation`, unproven). No occurrence is inferred, no timestamp fabricated, nothing renamed.
//  * ADR 0035 compatibility is the INJECTED rule applied to the verified payload and bound fingerprint; absent or throwing is an absent fact (Film `unavailable`), never an assumed `true`.
//  * Repeated references (the same body as pointer and as lineage, or twice in lineage) are one version carrying every `refs` entry; the repetition is counted, not collapsed silently.
//  * Control state: ONE bounded decode of the queue document per pass (retry records, the journal's `retry_or_hold` identity), the recovery revision and the recovery intents by keyset, mapped to `film.id` by
//    the P4 `mapControlRecords`. Hold records of the auxiliary stage are not part of this inventory and are named as `notInventoried`.
//  * Accounting is independent of the P4 report: rows read and handed over by table, bodies read, bytes, statements, cache hits, deferred keys, typed problems, and the balance against the identity counts taken
//    at the start. The legacy authority keeps serving while the pass runs, so a changed authority generation (`moved`) is reported honestly and the balance is then not asserted; the P18 journal replay from the
//    activation point is the mechanism that covers movement, not this loader.
//
// Limits are caller-named; the defaults below are PROVISIONAL tuning values, not product ceilings.
import {sha256Hex} from './sha256-sync.js';
import {canonicalJson} from './catalog-enrichment-plan.js';
import {declaredEvidenceOf,fingerprintBodyIdentityOk,mapControlRecords,rawFactsOf,reconcileCorpus,versionIdOfPayload} from './film-prediction-reconciler.js';
import {decodeQueueDocument,fingerprintKey,QUEUE_PREFIX} from './prediction-d1.js';

export const LOADER_VERSION=1;
export const LOADER_LIMITS=Object.freeze({pageKeys:50,maxRowsPerStatement:2000,maxBodyBytes:2*1024*1024,maxSpellings:64,maxQueueChunks:200,maxQueueChars:900000,intentPage:200});
// The retry budget after which a record is a hold. The same rule as the journal producer of src/prediction-d1.js (`attempts >= 10` is `held`).
export const RETRY_HOLD_ATTEMPTS=10;
export const NOT_INVENTORIED=Object.freeze(['aux_batch_stage_holds']);
export const BODY_PROBLEMS=Object.freeze(['body_missing','body_too_large','body_unparseable','digest_mismatch','row_body_disagree','fingerprint_body_missing','fingerprint_hash_mismatch','generation_record_mismatch','compatibility_unavailable']);
export class LoaderError extends Error{constructor(code,detail){super(code+(detail?': '+detail:''));this.name='LoaderError';this.code=code;}}

const HEX64=/^[0-9a-f]{64}$/;
const plain=v=>!!v&&typeof v==='object'&&!Array.isArray(v);
const cmp=(a,b)=>a<b?-1:a>b?1:0;
const posInt=n=>Number.isInteger(n)&&n>0;
const bytesOf=text=>new TextEncoder().encode(text).length;
const inc=(map,key,by=1)=>{map[key]=(map[key]||0)+by;};
const TABLES=['pointer','lineage','fingerprint'];

// The retry or hold identity of a queue retry record, the same fields as the journal family `retry_or_hold` (state, reason, until).
export const retryRecordOf=record=>({state:Number.isInteger(record?.attempts)&&record.attempts>=RETRY_HOLD_ATTEMPTS?'held':'retry',reason:record?.kind||record?.scope||'retry',until:record?.retryAt??null});

function normalizeLimits(limits={}){
 const out={...LOADER_LIMITS};
 for(const [k,v] of Object.entries(limits||{})){
  if(!Object.hasOwn(LOADER_LIMITS,k))throw new LoaderError('limits_invalid','unknown limit '+k);
  if(!posInt(v))throw new LoaderError('limits_invalid',k);
  out[k]=v;
 }
 return out;
}
async function many(report,db,sql,params=[]){
 report.statements++;
 if(!db||typeof db.prepare!=='function')throw new LoaderError('db_unavailable');
 return (await db.prepare(sql).bind(...params).all()).results||[];
}

// ---- the pinned inventory identity ------------------------------------------------------------------------------------------------------------------------------------------------------
// The identity the snapshot token pins as `source`: the loader contract version plus the digest of what the legacy inventory looked like when it was pinned (authority generations and row counts per table).
export async function readInventoryIdentity(db){
 const report={statements:0};
 const authority=(await many(report,db,'SELECT mode, generation, queue_generation AS queueGeneration, profile_generation AS profileGeneration FROM prediction_domain_authority WHERE id=1'))[0]??null;
 if(!authority)throw new LoaderError('authority_unreadable');
 const counts={};
 for(const [name,table] of [['pointer','prediction_pointer'],['lineage','prediction_lineage'],['fingerprint','prediction_fingerprint']])counts[name]=Number((await many(report,db,'SELECT count(*) AS n FROM '+table))[0]?.n??0);
 return {loaderVersion:LOADER_VERSION,authority:{mode:authority.mode,generation:authority.generation,queueGeneration:authority.queueGeneration,profileGeneration:authority.profileGeneration},counts};
}
export const inventoryDigestOf=identity=>sha256Hex(canonicalJson(identity));
// The `source` argument of `snapshotToken` of the P8 protocol.
export const sourcePinOf=identity=>({loaderVersion:LOADER_VERSION,inventoryDigest:inventoryDigestOf(identity)});

// ---- reading and verifying the immutable bodies -----------------------------------------------------------------------------------------------------------------------------------------
// readObject(key) -> text | null, injected. Returns {body} when the digest of the canonical JSON equals `digest`, else {problem}. A cache keyed by (key, digest) serves repeated references of one pass.
async function readVerified(ctx,key,digest){
 const cacheKey=key+'\u0000'+digest;
 if(ctx.cache.has(cacheKey)){ctx.report.bodies.cacheHits++;return ctx.cache.get(cacheKey);}
 let answer;
 try{
  ctx.report.bodies.reads++;
  const text=await ctx.readObject(key);
  if(text==null)answer={problem:'body_missing'};
  else{
   const size=bytesOf(text);ctx.report.bodies.bytes+=size;
   if(size>ctx.limits.maxBodyBytes)answer={problem:'body_too_large',bytes:size};
   else{
    let parsed;try{parsed=JSON.parse(text);}catch{parsed=undefined;}
    if(parsed===undefined||parsed===null||typeof parsed!=='object')answer={problem:'body_unparseable'};
    else if(!HEX64.test(String(digest))||sha256Hex(canonicalJson(parsed))!==digest)answer={problem:'digest_mismatch'};
    else answer={body:parsed};
   }
  }
 }catch{answer={problem:'body_missing',unreadable:true};}
 if(ctx.cache.size>=ctx.limits.pageKeys*16)ctx.cache.clear(); // bounded: the cache only serves one page worth of references
 ctx.cache.set(cacheKey,answer);
 return answer;
}
// A retained OLDER occurrence of a fingerprint. The legacy writer stores, create-only, the immutable content body at `fingerprints/<hash>.json` and the generation record (provenance: generatedAt, produced,
// fields, previous) at `fingerprint-generations/<hash>-s<schema>-p<prompt>.json` (src/enrichment.js writeFingerprint). Both are read by key; the body is verified by the fingerprint identity of its own bytes and
// the record only when it names the same Film, hash, schema and prompt. A missing record leaves provenance unknown (never inferred); a missing or mismatching body is a typed problem.
export const fingerprintGenerationKey=(key,hash,schema,prompt)=>'enrichment/films/'+encodeURIComponent(key)+'/fingerprint-generations/'+hash+'-s'+schema+'-p'+prompt+'.json';
async function readRetainedOccurrence(ctx,key,hash,schema,prompt){
 const cacheKey='occurrence\u0000'+key+'\u0000'+hash+'\u0000'+schema+'\u0000'+prompt;
 if(ctx.cache.has(cacheKey)){ctx.report.bodies.cacheHits++;return ctx.cache.get(cacheKey);}
 let answer;
 const parse=async objectKey=>{
  ctx.report.bodies.reads++;
  const text=await ctx.readObject(objectKey);
  if(text==null)return {missing:true};
  const size=bytesOf(text);ctx.report.bodies.bytes+=size;
  if(size>ctx.limits.maxBodyBytes)return {problem:'body_too_large'};
  try{const parsed=JSON.parse(text);return plain(parsed)?{value:parsed,size}:{problem:'body_unparseable'};}catch{return {problem:'body_unparseable'};}
 };
 try{
  const body=await parse(fingerprintKey(key,hash));
  if(body.missing)answer={problem:'fingerprint_body_missing'};
  else if(body.problem)answer={problem:body.problem};
  else if(!fingerprintBodyIdentityOk(body.value,hash)||(body.value.fingerprintHash!==undefined&&body.value.fingerprintHash!==hash))answer={problem:'fingerprint_hash_mismatch'};
  else{
   answer={body:body.value,generationKey:null,record:null};
   if(posInt(schema)&&posInt(prompt)){
    const generationKey=fingerprintGenerationKey(key,hash,schema,prompt),rec=await parse(generationKey);
    if(rec.value){
     const r=rec.value;
     if(r.fingerprintHash===hash&&r.fingerprintSchemaVersion===schema&&r.fingerprintPromptVersion===prompt&&(r.filmId===undefined||r.filmId===key)){answer.record=r;answer.generationKey=generationKey;}
     else answer.recordProblem='generation_record_mismatch';
    }else if(rec.problem)answer.recordProblem=rec.problem;
   }
  }
 }catch{answer={problem:'fingerprint_body_missing',unreadable:true};}
 ctx.cache.set(cacheKey,answer);
 return answer;
}
const occurrenceId=(key,hash,schema,prompt)=>sha256Hex(canonicalJson({v:1,kind:'legacy_generation',holder:String(key),fingerprintHash:String(hash),schema:schema??null,prompt:prompt??null}));
// The deterministic identity of a legacy occurrence: (holder key, content hash, schema, prompt) of the stored generation record. Not a timestamp and not an invented run.
export const legacyGenerationEventId=occurrenceId;

// ---- one fenced holder ------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// A key whose Film is not proven is never reconciled, so nothing is verified or read: the rows are handed over as typed source references (the declared digest stands for the version id and is NOT verified) so
// P4 reports every one as `fenced:*` and the inventory stays balanced. Repeated references of one declared digest are merged and counted.
function fencedHolderOf(ctx,key,rows){
 const versions=new Map();
 const refs=[];
 if(rows.pointer)refs.push({kind:'pointer',stamp:rows.pointer.updated_at??null,row:rows.pointer});
 for(const row of rows.lineage)refs.push({kind:'lineage',stamp:row.replaced_at??null,row});
 for(const ref of refs){
  const id=String(ref.row.content_sha256);
  if(versions.has(id)){versions.get(id).refs.push({kind:ref.kind,stamp:ref.stamp});ctx.report.repeatedRefs++;continue;}
  versions.set(id,{versionId:id,source:{objectKey:ref.row.r2_key,contentHash:ref.row.content_sha256},refs:[{kind:ref.kind,stamp:ref.stamp}],loaderProblem:'fenced_unread',boundGeneration:null});
 }
 const generations=[];
 if(rows.fingerprint){const fp=rows.fingerprint;generations.push({eventId:occurrenceId(key,fp.fingerprint_hash,fp.schema_version,fp.prompt_version),contentHash:fp.fingerprint_hash,schema:fp.schema_version,prompt:fp.prompt_version,produced:'unknown',basis:'unknown_legacy',generatedAt:fp.generated_at??null,invalidatedAt:fp.invalidated_at??null,source:{objectKey:fp.r2_key,contentHash:fp.content_sha256},loaderProblem:'fenced_unread'});}
 return {holder:{key,versions:[...versions.values()],generations},problems:[],handedRows:{pointer:rows.pointer?1:0,lineage:rows.lineage.length,fingerprint:rows.fingerprint?1:0}};
}

// ---- one holder -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// rows: {pointer: row|null, lineage: [row], fingerprint: row|null} of one historical key. Returns the P4 holder and its accounting. Reads at most one body per distinct reference and per retained occurrence.
async function holderOf(ctx,key,rows){
 const problems=[],generations=new Map(),versions=new Map(),stubs=[];
 const addProblem=(code,ref)=>{problems.push({code,ref});inc(ctx.report.problems,code);};
 const addGeneration=gen=>{if(!generations.has(gen.eventId)){generations.set(gen.eventId,gen);return true;}return false;};
 // the one generation occurrence of the overwritten-in-place legacy fingerprint row: `r2_key` is the immutable content body `fingerprints/<hash>.json`, `content_sha256` the digest of its canonical JSON
 const fp=rows.fingerprint;
 if(fp){
  const got=await readVerified(ctx,fp.r2_key,fp.content_sha256);
  const gen={eventId:occurrenceId(key,fp.fingerprint_hash,fp.schema_version,fp.prompt_version),contentHash:fp.fingerprint_hash,schema:fp.schema_version,prompt:fp.prompt_version,produced:'unknown',basis:'unknown_legacy',generatedAt:fp.generated_at??null,invalidatedAt:fp.invalidated_at??null,source:{objectKey:fp.r2_key,contentHash:fp.content_sha256}};
  if(got.body){
   gen.body=got.body;
   if(typeof got.body.produced==='string')gen.produced=got.body.produced;
   // a body whose own bytes do not carry the row's identity stays evidence; P4 marks the binding `fingerprint_mismatch`
   if(!fingerprintBodyIdentityOk(got.body,fp.fingerprint_hash)){gen.loaderProblem='fingerprint_hash_mismatch';addProblem('fingerprint_hash_mismatch',fp.r2_key);}
  }else{gen.loaderProblem=got.problem==='body_missing'?'fingerprint_body_missing':got.problem;addProblem(gen.loaderProblem,fp.r2_key);}
  addGeneration(gen);
 }
 const refs=[];
 if(rows.pointer)refs.push({kind:'pointer',stamp:rows.pointer.updated_at??null,row:rows.pointer});
 for(const row of rows.lineage)refs.push({kind:'lineage',stamp:row.replaced_at??null,row});
 for(const ref of refs){
  const row=ref.row,got=await readVerified(ctx,row.r2_key,row.content_sha256);
  const source={objectKey:row.r2_key,contentHash:row.content_sha256},provenance={kind:ref.kind,stamp:ref.stamp};
  if(!got.body){
   // typed stub: the reference is kept (and counted) but carries no payload, so P4 cannot choose it and the Film is not reconciled on partial truth
   const id='unreadable:'+sha256Hex(canonicalJson({key,ref:ref.kind,stamp:ref.stamp,objectKey:row.r2_key,contentHash:row.content_sha256}));
   addProblem(got.problem,row.r2_key);
   stubs.push({versionId:id,source,refs:[provenance],loaderProblem:got.problem,boundGeneration:null});
   continue;
  }
  const payload=got.body,versionId=versionIdOfPayload(payload);
  if(versions.has(versionId)){versions.get(versionId).refs.push(provenance);ctx.report.repeatedRefs++;continue;}
  // the row's mutable projection must agree with the verified body it points at; a disagreement is evidence, not something to pick a side of
  const disagree=(row.fingerprint_hash!=null&&payload.fingerprintHash!==undefined&&row.fingerprint_hash!==payload.fingerprintHash)||(row.taste_profile_hash!=null&&payload.tasteProfileHash!==undefined&&row.taste_profile_hash!==payload.tasteProfileHash);
  // the bound occurrence: the current legacy row when it IS the payload's (hash, schema, prompt), else a retained verified occurrence, else the optional journal evidence hook, else unknown (never inferred)
  let bound=null,boundGen=null;
  const hash=typeof payload.fingerprintHash==='string'?payload.fingerprintHash:null,schema=payload.fingerprintSchemaVersion,prompt=payload.fingerprintPromptVersion??1;
  if(hash){
   const id=occurrenceId(key,hash,schema,prompt);
   if(generations.has(id)){bound=id;boundGen=generations.get(id);}
   else{
    const retained=await readRetainedOccurrence(ctx,key,hash,schema,prompt);
    if(retained.body){
     const rec=retained.record;
     addGeneration({eventId:id,contentHash:hash,schema:rec?.fingerprintSchemaVersion??retained.body.fingerprintSchemaVersion,prompt:rec?.fingerprintPromptVersion??retained.body.fingerprintPromptVersion??1,
      produced:typeof rec?.produced==='string'?rec.produced:'unknown',basis:'unknown_legacy',generatedAt:rec?.generatedAt??null,invalidatedAt:null,body:retained.body,
      source:{objectKey:fingerprintKey(key,hash),contentHash:hash}});
     if(!rec&&retained.recordProblem&&retained.recordProblem!=='body_missing'&&retained.recordProblem!=='fingerprint_body_missing')addProblem(retained.recordProblem,fingerprintKey(key,hash));
     ctx.report.derivedGenerations++;
     bound=id;boundGen=generations.get(id);
    }else{
     let evidence=null;
     if(ctx.retained){try{evidence=await ctx.retained({key,fingerprintHash:hash,schema,prompt});}catch{evidence=null;}}
     if(plain(evidence)&&typeof evidence.eventId==='string'&&evidence.contentHash===hash){
      if(addGeneration({basis:'unknown_legacy',produced:'unknown',...evidence}))ctx.report.derivedGenerations++;
      ctx.report.retainedEvidence++;bound=evidence.eventId;boundGen=generations.get(evidence.eventId);
     }else if(retained.problem!=='fingerprint_body_missing'||retained.unreadable)addProblem(retained.problem,fingerprintKey(key,hash));
    }
   }
  }
  let compatible;
  if(!disagree&&boundGen&&!boundGen.loaderProblem){
   try{const verdict=await ctx.compatibility({key,payload,generation:boundGen});if(typeof verdict==='boolean')compatible=verdict;else addProblem('compatibility_unavailable',versionId);}
   catch{addProblem('compatibility_unavailable',versionId);}
  }else if(boundGen?.loaderProblem)addProblem('compatibility_unavailable',versionId);
  if(disagree)addProblem('row_body_disagree',row.r2_key);
  const entry={versionId,outcome:{predictedRating:payload.predictedRating,probability4Plus:payload.probability4Plus,confidence:payload.confidence},payload,boundGeneration:bound,declared:declaredEvidenceOf(payload.confidenceAssessment),source,refs:[provenance]};
  if(compatible!==undefined)entry.compatible=compatible;
  if(disagree)entry.loaderProblem='row_body_disagree';
  versions.set(versionId,entry);
 }
 return {holder:{key,versions:[...versions.values(),...stubs],generations:[...generations.values()]},problems,handedRows:{pointer:rows.pointer?1:0,lineage:rows.lineage.length,fingerprint:fp?1:0}};
}

// ---- pages ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
const POINTER_SQL='SELECT film_id, taste_profile_version, taste_profile_hash, fingerprint_hash, fingerprint_schema_version, prediction_prompt_version, predicted_rating, r2_key, content_sha256, updated_at FROM prediction_pointer WHERE film_id IN (SELECT value FROM json_each(?)) ORDER BY film_id LIMIT ?';
const LINEAGE_SQL='SELECT film_id, replaced_at, predicted_rating, taste_profile_version, fingerprint_hash, r2_key, content_sha256 FROM prediction_lineage WHERE film_id IN (SELECT value FROM json_each(?)) ORDER BY film_id, replaced_at LIMIT ?';
const FINGERPRINT_SQL='SELECT film_id, fingerprint_hash, schema_version, prompt_version, generated_at, invalidated_at, r2_key, content_sha256 FROM prediction_fingerprint WHERE film_id IN (SELECT value FROM json_each(?)) ORDER BY film_id LIMIT ?';
const KEYS_SQL='SELECT film_id AS key FROM (SELECT film_id FROM prediction_pointer WHERE film_id>? UNION SELECT film_id FROM prediction_lineage WHERE film_id>? UNION SELECT film_id FROM prediction_fingerprint WHERE film_id>?) ORDER BY film_id LIMIT ?';

async function readRows(ctx,keys){
 const list=JSON.stringify(keys),cap=ctx.limits.maxRowsPerStatement;
 const out={pointer:new Map(),lineage:new Map(),fingerprint:new Map()};
 for(const [name,sql] of [['pointer',POINTER_SQL],['lineage',LINEAGE_SQL],['fingerprint',FINGERPRINT_SQL]]){
  const rows=await many(ctx.report,ctx.db,sql,[list,cap+1]);
  if(rows.length>cap)throw new LoaderError('page_row_budget',name+' rows exceed '+cap+' for '+keys.length+' keys');
  ctx.report.rows.read[name]+=rows.length;
  for(const row of rows){
   if(name==='lineage'){if(!out.lineage.has(row.film_id))out.lineage.set(row.film_id,[]);out.lineage.get(row.film_id).push(row);}
   else out[name].set(row.film_id,row);
  }
 }
 return out;
}
const rowsOfKey=(rows,key)=>({pointer:rows.pointer.get(key)??null,lineage:rows.lineage.get(key)??[],fingerprint:rows.fingerprint.get(key)??null});
const hasRows=r=>!!r.pointer||r.lineage.length>0||!!r.fingerprint;

function newReport(seedDigest,after,startIdentity){
 return {loaderVersion:LOADER_VERSION,status:'running',reason:null,cursor:after??null,pages:0,statements:0,
  keys:{seen:0,fenced:0,owned:0,deferred:0},items:{films:0,fencedKeys:0},
  rows:{read:{pointer:0,lineage:0,fingerprint:0},handed:{pointer:0,lineage:0,fingerprint:0}},
  bodies:{reads:0,cacheHits:0,bytes:0},repeatedRefs:0,retainedEvidence:0,derivedGenerations:0,problems:{},stubs:0,
  startIdentity:startIdentity??null,endAuthority:null,moved:null,balance:null,observedDigest:seedDigest};
}

// createInventory({db, readObject, resolve, spellingsOf, compatibility, retained?, limits?, after?, maxPages?, seedDigest?, identity?}) -> {items, report}
//  items:  an async iterable of P4 items {film, holders, loader}, consumable by `reconcileCorpus`. A fenced key is `{film:null, holders:[holder]}`; a proven Film is `{film, holders:[every spelling with rows]}`.
//  report(): the accounting snapshot (also valid while the pass is running). status: `running` | `complete` | `holdpoint` (maxPages) | `resource_limited` | `read_failed`.
//  A resumed pass starts at `after` (the previous report's `cursor`) with `seedDigest` (its `observedDigest`) and ends with the digest an unbroken pass would produce.
export function createInventory(options){
 const {db,readObject,resolve,spellingsOf,compatibility,retained=null,after=null,maxPages=Infinity,seedDigest=null,identity=null}=options||{};
 for(const [name,fn] of [['readObject',readObject],['resolve',resolve],['spellingsOf',spellingsOf],['compatibility',compatibility]])if(typeof fn!=='function')throw new LoaderError('injection_required',name);
 if(!db||typeof db.prepare!=='function')throw new LoaderError('injection_required','db');
 if(maxPages!==Infinity&&!posInt(maxPages))throw new LoaderError('limits_invalid','maxPages');
 const limits=normalizeLimits(options.limits);
 const report=newReport(seedDigest??sha256Hex('legacy-holder-inventory:'+LOADER_VERSION),after,identity);
 const ctx={db,readObject,compatibility,retained,limits,report,cache:new Map()};
 const stop=(status,reason)=>{report.status=status;report.reason=reason;};
 const resolveOf=key=>{try{const r=resolve(key);return plain(r)?r:{fence:'identity_unproven'};}catch{return {fence:'identity_unproven'};}};

 async function* items(){
  let cursor=after,pages=0;
  const owned=new Set(); // Films handed over in THIS pass, so a spelling met later in the pass is never handed twice
  while(true){
   if(pages>=maxPages){stop('holdpoint','max_pages');return;}
   let keys;
   try{keys=(await many(report,db,KEYS_SQL,[cursor??'',cursor??'',cursor??'',limits.pageKeys])).map(r=>r.key);}
   catch(error){stop('read_failed',error?.code||'keys_unreadable');return;}
   if(!keys.length){stop('complete',null);break;}
   // attribution first, then one row read for every key the page needs (the page keys plus the other spellings of their Films)
   const resolved=new Map(),spellings=new Map();
   let overBudget=null;
   for(const key of keys){
    const r=resolveOf(key);resolved.set(key,r);
    if(r.fence||typeof r.filmId!=='string'||!r.filmId)continue;
    if(!spellings.has(r.filmId)){
     let list;try{list=spellingsOf(r.filmId);}catch{list=null;}
     list=Array.isArray(list)?[...new Set([...list.map(String),key])].sort(cmp):[key];
     // a spelling that resolves to ANOTHER Film is not this Film's holder
     list=list.filter(s=>s===key||(()=>{const x=resolveOf(s);return !x.fence&&x.filmId===r.filmId;})());
     if(list.length>limits.maxSpellings){overBudget='spellings_budget';break;}
     spellings.set(r.filmId,list);
    }
   }
   if(overBudget){stop('resource_limited',overBudget);return;}
   const wanted=[...new Set([...keys,...[...spellings.values()].flat()])].sort(cmp);
   let rows;
   try{rows=await readRows(ctx,wanted);}
   catch(error){
    if(error instanceof LoaderError&&error.code==='page_row_budget'){stop('resource_limited',error.code+(keys.length===1?':single_key':''));return;}
    stop('read_failed',error?.code||'rows_unreadable');return;
   }
   // the pass would otherwise count a spelling's rows twice if its owner sits on another page: rows are handed over only with their owner
   const handed=[];
   for(const key of keys){
    report.keys.seen++;
    const r=resolved.get(key);
    if(r.fence||typeof r.filmId!=='string'||!r.filmId){
     report.keys.fenced++;
     const {holder,handedRows}=fencedHolderOf(ctx,key,rowsOfKey(rows,key));
     handed.push({film:null,holders:[holder],loader:{ownerKey:key,fenced:r.fence??'identity_unproven'},handedRows});
     continue;
    }
    const list=spellings.get(r.filmId),withRows=list.filter(s=>hasRows(rowsOfKey(rows,s)));
    const owner=withRows[0]??key;
    if(owner!==key||owned.has(r.filmId)){report.keys.deferred++;continue;}
    owned.add(r.filmId);report.keys.owned++;
    const holders=[],total={pointer:0,lineage:0,fingerprint:0};
    for(const s of withRows){const h=await holderOf(ctx,s,rowsOfKey(rows,s));holders.push(h.holder);for(const t of TABLES)total[t]+=h.handedRows[t];}
    handed.push({film:r.filmId,holders,loader:{ownerKey:key,spellings:withRows},handedRows:total});
   }
   for(const item of handed){
    const {handedRows,...rest}=item;
    for(const t of TABLES)report.rows.handed[t]+=handedRows[t];
    if(rest.film===null)report.items.fencedKeys++;else report.items.films++;
    report.stubs+=rest.holders.reduce((n,h)=>n+h.versions.filter(v=>v.loaderProblem&&!v.payload).length,0);
    report.observedDigest=sha256Hex(report.observedDigest+'|'+canonicalJson({film:rest.film,facts:rawFactsOf(rest)}));
    yield rest;
   }
   cursor=keys[keys.length-1];report.cursor=cursor;pages++;report.pages=pages;
  }
  // end of the pass: the balance against the identity counts at the start, honest about movement
  try{
   const end=await readInventoryIdentity(db);
   report.endAuthority=end.authority;
   if(identity){
    report.moved=canonicalJson(end.authority)!==canonicalJson(identity.authority);
    const expected=identity.counts,observed=report.rows.handed;
    report.balance={expected,observed:{...observed},equal:TABLES.every(t=>expected[t]===observed[t]),asserted:report.moved===false&&after==null};
   }
  }catch{report.balance={expected:null,observed:{...report.rows.handed},equal:null,asserted:false};}
 }
 return {items:items(),report:()=>JSON.parse(JSON.stringify(report))};
}

// ---- control state (retry or hold, recovery revision and intents) ----------------------------------------------------------------------------------------------------------------------
// ONE bounded decode of the queue document, then the recovery revision and the intents by keyset. Keys are historical spellings; the P4 `mapControlRecords` maps them to `film.id` (equal records of several
// spellings collapse, differing ones are ambiguous with every source, a fenced key maps to nothing). Absent recovery tables are `recovery_not_installed`, not an empty set.
export async function loadControlState({db,resolve,limits={}}){
 const lim=normalizeLimits(limits);
 const report={statements:0},accounting={queueDecodes:0,queueChunks:0,queueChars:0,queueGeneration:null,retryRecords:0,recoveryRevision:null,intentRows:0,intentPages:0,statements:0,problems:[],notInventoried:[...NOT_INVENTORIED]};
 const out={retry:null,recovery:null,accounting};
 // retry records inside the queue document
 try{
  const chunks=await many(report,db,'SELECT seq, chunk_text AS chunk, generation FROM prediction_queue ORDER BY seq LIMIT ?',[lim.maxQueueChunks+1]);
  if(chunks.length>lim.maxQueueChunks)accounting.problems.push('queue_budget:chunks');
  else if(chunks.length){
   const text=chunks.map(c=>c.chunk).join('');
   accounting.queueChunks=chunks.length;accounting.queueChars=text.length;accounting.queueGeneration=chunks[0].generation;
   if(chunks.some(c=>c.generation!==chunks[0].generation))accounting.problems.push('queue_generation_mixed');
   else if(text.length>lim.maxQueueChars)accounting.problems.push('queue_budget:chars');
   else{
    accounting.queueDecodes=1;
    let doc;try{doc=JSON.parse(text.startsWith(QUEUE_PREFIX)?text.slice(QUEUE_PREFIX.length):text);doc=decodeQueueDocument(doc);}catch{doc=undefined;accounting.problems.push('queue_unreadable');}
    if(doc!==undefined){
     const entries=Object.entries(plain(doc?.retries)?doc.retries:{}).map(([key,record])=>({key,record:retryRecordOf(record)}));
     accounting.retryRecords=entries.length;
     out.retry=mapControlRecords(entries,{resolve});
    }
   }
  }else out.retry=mapControlRecords([],{resolve});
 }catch(error){accounting.problems.push('queue_read_failed');}
 // recovery revision and intents
 try{
  const revision=await many(report,db,'SELECT revision FROM prediction_recovery_revision WHERE id=1');
  accounting.recoveryRevision=revision[0]?.revision??null;
  const entries=[];let afterCohort='',afterFilm='';
  while(true){
   const page=await many(report,db,'SELECT cohort_id AS cohortId, film_id AS filmId, mode, prediction_token AS predictionToken, fingerprint_token AS fingerprintToken, state FROM prediction_recovery_intent WHERE (cohort_id>? OR (cohort_id=? AND film_id>?)) ORDER BY cohort_id, film_id LIMIT ?',[afterCohort,afterCohort,afterFilm,lim.intentPage]);
   if(!page.length)break;
   accounting.intentPages++;accounting.intentRows+=page.length;
   for(const row of page)entries.push({key:row.filmId,record:{cohortId:row.cohortId,state:row.state,mode:row.mode,tokens:{prediction:row.predictionToken,fingerprint:row.fingerprintToken??null}}});
   const last=page[page.length-1];afterCohort=last.cohortId;afterFilm=last.filmId;
   if(page.length<lim.intentPage)break;
  }
  out.recovery={revision:accounting.recoveryRevision,intents:mapControlRecords(entries,{resolve})};
 }catch(error){
  accounting.problems.push(/no such table/i.test(String(error?.message))?'recovery_not_installed':'recovery_read_failed');
 }
 accounting.statements=report.statements;
 return out;
}

// ---- the integration contract with P4 and the P8 protocol ---------------------------------------------------------------------------------------------------------------------------------
// The dry run: the real P4 `reconcileCorpus` over the inventory, plus the loader report. Nothing is written.
export async function dryRun(options,{resolve,assess,onFilm=null}){
 const inventory=createInventory({...options,resolve:options.resolve??resolve});
 const reconcile=await reconcileCorpus(inventory.items,{resolve,assess,onFilm});
 return {reconcile,loader:inventory.report()};
}
// The counts the P8 operation binding and the typed baseline receipt take (`films`, `inventoried`, `recorded`, `unaccounted`, `fenced`, `unavailable`), or a typed refusal. They come from the P4 corpus accounting;
// the loader adds only what it independently knows: an incomplete pass is `loader_incomplete`, a body problem count is carried beside them, and rows missing against an UNMOVED authority are `unaccounted`.
export function baselineCountsOf({reconcile,loader}){
 if(!reconcile||!loader)return {counts:null,problem:'inputs_required'};
 if(loader.status!=='complete')return {counts:null,problem:'loader_incomplete',status:loader.status,reason:loader.reason,cursor:loader.cursor};
 const fenced=Object.values(reconcile.fenced||{}).reduce((a,b)=>a+b,0);
 const missing=loader.balance?.asserted&&!loader.balance.equal?TABLES.reduce((n,t)=>n+Math.abs((loader.balance.expected?.[t]??0)-(loader.balance.observed?.[t]??0)),0):0;
 const counts={films:reconcile.films,inventoried:reconcile.inventoried,recorded:reconcile.recorded,unaccounted:reconcile.unaccounted+missing,fenced,unavailable:reconcile.outcomes?.unavailable??0};
 const handed=TABLES.reduce((n,t)=>n+loader.rows.handed[t],0);
 // each stored row is one version or generation of the P4 input, minus the repeated references merged into one version, plus the retained occurrences derived from immutable bodies (not rows)
 const expectedInventoried=handed-loader.repeatedRefs+loader.derivedGenerations;
 const extra={loaderRowsHanded:handed,repeatedRefs:loader.repeatedRefs,derivedGenerations:loader.derivedGenerations,stubs:loader.stubs,problems:loader.problems,moved:loader.moved,inventoryDigest:loader.observedDigest,manifestDigest:reconcile.manifestDigest};
 if(expectedInventoried!==reconcile.inventoried)return {counts:{...counts,unaccounted:counts.unaccounted+Math.abs(expectedInventoried-reconcile.inventoried)},problem:'loader_p4_unbalanced',extra};
 return {counts,problem:null,extra};
}
