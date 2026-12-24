// AIR-923 (ADR 0245 node P8, gap G3, offline and dormant). The bounded loader of the LEGACY prediction holders: it turns the existing legacy authority (D1 tables prediction_pointer, prediction_lineage and
// prediction_fingerprint, the immutable R2 bodies they reference, the retry records inside the queue document and the recovery revision and intents) into the input of the P4 comparator
// (`reconcileHolders` / `reconcileCorpus` of src/film-prediction-reconciler.js). Nothing in the Worker, the runner, a route, a script or a tool imports this file (tests/prediction-legacy-holder-loader.mjs
// proves it by import closure) and it performs NO production read by itself: the database handle, the object reader, the identity resolver and the compatibility rule are INJECTED by a caller that holds
// the owner authorization of the operation (AIR-926). It never writes, renames, deletes, retries, enables or fences anything.
//
// Contract:
//  * PINNED. A pass is opened against a mandatory pin: the inventory identity read at the pin point (`readInventoryIdentity`: authority generations, row counts per table, recovery revision) and the digest of the
//    canonical identity mapping the caller read (`mappingDigest`, re-readable through `readMappingDigest`). After a successful pin remint (`mappingStartObserved`) the opening mapping check is that observation and is not reminted; otherwise the opening remint runs. The opening observation must equal the pin, else nothing is read (`pin_moved`). The closing remint always runs. The closing observation
//    compares the SAME pin; a moved source, a moved mapping, drifted counts or a closing read that failed leave the pass `complete` but its coverage UNPROVEN (typed, never waived): the legacy authority keeps
//    serving while a pass runs, and what covers movement is the P18 journal replay from the activation point, which this loader neither reads nor assumes.
//  * Inventory by HISTORICAL KEY, bounded keyset. One page is `pageKeys` distinct keys (each table is read with `film_id > cursor ORDER BY film_id LIMIT n` on its primary key and merged, so no statement
//    reads a collection suffix), then the rows of those keys and of the other spellings of their Films, with a row budget per statement. An item is handed over key by key; nothing accumulates a page.
//  * HANDOFF-BOUNDARY CHECKPOINT. Counters, the loader digest chain and the cursor advance only when the consumer has RETURNED from the last item of a page (a generator resumes after a yield only then), so a
//    consumer that fails mid-page leaves the previous page's checkpoint intact. The checkpoint binds the cursor, the limits, the pin, the accumulated independent counts and the loader digest chain; `dryRun`
//    adds the P4 report (counts and manifest chain) taken at the same boundary. A resume verifies the checkpoint (digest, pin, limits) and ends with exactly the counts and digests of an unbroken pass.
//  * Source ref and canonical target are separate. A historical key is only a source reference. Attribution to ONE canonical `film.id` is whatever the injected `resolve(key)` proves (redirect-aware, a typed
//    fence otherwise) and the injected `spellingsOf(filmId)` names the other keys of that Film. Both must agree: a failing or incomplete alias set, or a spelling that resolves elsewhere, FENCES the key
//    (`identity_unproven` / `identity_conflict`); nothing is silently reduced to `[key]`. A proven Film is handed over exactly once, at its smallest key that has rows.
//  * Immutable bodies by key, digest verified, bounded. `readObject(key,{maxBytes})` returns null (missing) or `{bytes, text}` with `text` null when `bytes>maxBytes` (the reader checks the size BEFORE
//    allocating); actual UTF-8 bytes are accounted per object, per Film, per pass, including failed and over-limit reads. A prediction body is accepted only when the digest of its canonical JSON equals
//    `content_sha256` (the P4 `versionIdOfPayload`); a fingerprint body when that digest and the legacy full-body identity (evidence INCLUDED) both hold and it names the holder. A missing, unparseable,
//    oversized or mismatching body never becomes a payload: the version is a typed STUB (no payload, no proof) so P4 keeps it unproven and the Film `unavailable`.
//  * Occurrence provenance is what was PROVEN. The legacy `prediction_fingerprint` row is overwritten in place; its `features_json` is the committed record (produced, fields, previous, prompt, stamp) and its
//    immutable body omits those. Evidence kinds: `observed_current` (the committed row, verified against its own features and body), `first_immutable_record` (a retained generation record that satisfies the
//    legacy writer's record contract; it is the FIRST creation of that (hash, schema, prompt) and can predate later same-content regenerations or restores, so it is handed over as evidence and BINDS NOTHING) and
//    `journal_proven` (an injected hook whose evidence is verified here for the version, the reference, owner, hash, schema, prompt, stamp and typed source commit). A reference binds to an occurrence only on proof:
//    journal evidence specific to that version and reference, or the observed current row when its stored stamp is valid and not younger than the prediction. A bound occurrence that is evidence only for the importer
//    (a restoration is not a new occurrence, ADR 0245 decision 13) keeps the exact reference but the version is NON-EXECUTABLE (`occurrence_not_executable:*`, P4 `source_unproven`): it is never chosen. A prediction body with no
//    fingerprint prompt stamp reads as version 1 (ADR 0035 section 1) to find its occurrence; the body is not changed and a stored ROW's prompt version is never defaulted. No occurrence is inferred, no timestamp fabricated, no evidence discarded.
//  * ADR 0035 compatibility is the INJECTED rule applied to the verified payload and bound fingerprint; absent or throwing is an absent fact (Film `unavailable`), never an assumed `true`. `ruleCompatibility`
//    builds that provider from the real `predictionTransitionCompatibility` with pinned inputs (registry, target, profile, mode); the pinned inputs are part of the provider's `pin`.
//  * Every reference is validated before any merge: each pointer or lineage row is checked against its verified body (rating, profile version and hash, fingerprint hash and schema, prediction prompt, display
//    projection) and keeps its own key, digest and row facts in `refs`, so a repeated body cannot hide a disagreeing row.
//  * Control state: ONE bounded decode of the queue document per pass, taken only after its chunks were proven contiguous, single-generation and equal to the pinned queue generation; retry records keep their
//    exact facts beside the journal parity descriptor; the recovery revision is pinned before and after the bounded intent traversal; recovery intents keep `canonical_film_id`, lifecycle and expiry facts and a
//    spelling whose resolution contradicts the recorded canonical Film is a typed conflict. The auxiliary batch stage is the P18 stage family; its drain/preserve coverage belongs to G4/P11 and it is named
//    `notInventoried` so no baseline can claim it.
//
// Limits are caller-named; the defaults below are PROVISIONAL tuning values, not product ceilings (a holdpoint, not a failure, when only a pass budget is reached).
import {sha256Hex} from './sha256-sync.js';
import {canonicalJson} from './catalog-enrichment-plan.js';
import {declaredEvidenceOf,fingerprintBodyIdentityOk,mapControlRecords,rawFactsOf,reconcileCorpus,versionIdOfPayload} from './film-prediction-reconciler.js';
import {decodeQueueDocument,fingerprintKey,QUEUE_PREFIX} from './prediction-d1.js';

export const LOADER_VERSION=2;
export const LOADER_LIMITS=Object.freeze({pageKeys:50,maxRowsPerStatement:2000,maxBodyBytes:2*1024*1024,maxSpellings:64,maxFilmBodies:64,maxFilmBytes:8*1024*1024,maxPassBytes:64*1024*1024,maxQueueChunks:200,maxQueueBytes:1024*1024,intentPage:200,maxIntentRows:20000,maxControlBytes:16*1024*1024,maxPageSqlBytes:16*1024*1024});
// The retry budget after which a record is a hold. The same rule as the journal producer of src/prediction-d1.js (`attempts >= 10` is `held`).
export const RETRY_HOLD_ATTEMPTS=10;
export const NOT_INVENTORIED=Object.freeze(['aux_batch_stage_holds']);
export const EVIDENCE_KINDS=Object.freeze(['observed_current','first_immutable_record','journal_proven']);
export class LoaderError extends Error{constructor(code,detail){super(code+(detail?': '+detail:''));this.name='LoaderError';this.code=code;}}

const HEX64=/^[0-9a-f]{64}$/;
const PRODUCED=['generated','partial','restored'];
const RECORD_KEYS=['filmId','fingerprintHash','fingerprintSchemaVersion','fingerprintPromptVersion','generatedAt','produced','fields','previous'];
const plain=v=>!!v&&typeof v==='object'&&!Array.isArray(v);
const cmp=(a,b)=>a<b?-1:a>b?1:0;
const posInt=n=>Number.isInteger(n)&&n>0;
const bytesOf=text=>new TextEncoder().encode(text).length;
const inc=(map,key,by=1)=>{map[key]=(map[key]||0)+by;};
const canon=v=>{try{return canonicalJson(v);}catch{return '\u0000unserializable';}};
const stamp=v=>typeof v==='string'&&Number.isFinite(Date.parse(v));
const TABLES=['pointer','lineage','fingerprint'];
const clone=v=>JSON.parse(JSON.stringify(v));

// The retry or hold identity of a queue retry record, the same fields as the journal family `retry_or_hold` (state, reason, until). It is the PARITY descriptor; the exact record facts travel beside it.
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
// every statement is accounted (count and the UTF-8 bytes of what it returned), pin and control statements included
async function many(work,db,sql,params=[]){
 work.statements++;
 if(!db||typeof db.prepare!=='function')throw new LoaderError('db_unavailable');
 const rows=(await db.prepare(sql).bind(...params).all()).results||[];
 work.sqlBytes+=bytesOf(JSON.stringify(rows));
 return rows;
}
// `pinScan` is the explicit full-table work of the pin and closing observations (a count(*) per table reads every row of it: linear in the inventory, not constant); it is accounted apart from the paging work.
const newWork=()=>({statements:0,sqlBytes:0,objectReads:0,objectBytes:0,cacheHits:0,pinScan:{statements:0,rowsScanned:0},peak:{filmBytes:0,filmObjects:0,pageRows:0,pageSqlBytes:0}});

// ---- the pinned inventory identity ------------------------------------------------------------------------------------------------------------------------------------------------------
// What the legacy inventory looked like when it was pinned: authority generations, row counts per table and the recovery revision (`null` when the recovery tables are not installed).
export async function readInventoryIdentity(db,work=newWork()){
 const authority=(await many(work,db,'SELECT mode, generation, queue_generation AS queueGeneration, profile_generation AS profileGeneration FROM prediction_domain_authority WHERE id=1'))[0]??null;
 if(!authority)throw new LoaderError('authority_unreadable');
 const counts={};
 for(const [name,table] of [['pointer','prediction_pointer'],['lineage','prediction_lineage'],['fingerprint','prediction_fingerprint']]){counts[name]=Number((await many(work,db,'SELECT count(*) AS n FROM '+table))[0]?.n??0);work.pinScan.statements++;work.pinScan.rowsScanned+=counts[name];}
 let recovery;
 try{const r=await many(work,db,'SELECT revision FROM prediction_recovery_revision WHERE id=1');recovery={installed:true,revision:r[0]?.revision??null};}
 catch(error){if(/no such table/i.test(String(error?.message)))recovery={installed:false,revision:null};else throw error;}
 return {loaderVersion:LOADER_VERSION,authority:{mode:authority.mode,generation:authority.generation,queueGeneration:authority.queueGeneration,profileGeneration:authority.profileGeneration},counts,recovery};
}
export const inventoryDigestOf=(identity,mappingDigest,comparison=null)=>sha256Hex(canonicalJson({identity,mappingDigest:mappingDigest??null,comparison:comparison??null}));
// The `source` argument of `snapshotToken` of the P8 protocol: the loader contract version and the digest of the pinned identity AND canonical identity mapping.
export const sourcePinOf=(identity,mappingDigest,comparison=null)=>({loaderVersion:LOADER_VERSION,inventoryDigest:inventoryDigestOf(identity,mappingDigest,comparison)});

function pinOf(pin){
 if(!plain(pin)||!plain(pin.identity)||typeof pin.mappingDigest!=='string'||!pin.mappingDigest||typeof pin.readMappingDigest!=='function'||typeof pin.comparison!=='string'||!pin.comparison)throw new LoaderError('pin_required','identity, mappingDigest, readMappingDigest and comparison');
 if(pin.identity.loaderVersion!==LOADER_VERSION||!plain(pin.identity.authority)||!plain(pin.identity.counts)||!plain(pin.identity.recovery))throw new LoaderError('pin_invalid','identity shape');
 return {identity:pin.identity,mappingDigest:pin.mappingDigest,readMappingDigest:pin.readMappingDigest,comparison:pin.comparison,digest:inventoryDigestOf(pin.identity,pin.mappingDigest,pin.comparison),mappingStartObserved:pin.mappingStartObserved===true};
}
// what moved between the pin and now. After a successful pin remint the opening mapping check is that observation; the closing remint still runs.
async function observe(ctx,{closing=false}={}){
 const now=await readInventoryIdentity(ctx.db,ctx.work),base=ctx.pin.identity;
 const mapping=ctx.pin.mappingStartObserved&&!closing?ctx.pin.mappingDigest:String(await ctx.pin.readMappingDigest());
 const comparison=typeof ctx.compatibility.readPin==='function'?String(await ctx.compatibility.readPin())!==ctx.pin.comparison:false;
 return {comparison,authority:canon(now.authority)!==canon(base.authority),recovery:canon(now.recovery)!==canon(base.recovery),counts:canon(now.counts)!==canon(base.counts),mapping:mapping!==ctx.pin.mappingDigest,at:now};
}
// movement is classified, never waived: a changed mapping, a moved authority/recovery source (journal coverage is NOT proven by this loader), or counts that drifted under an unmoved authority generation
const coverageProblemOf=o=>o.mapping?'mapping_moved':o.comparison?'comparison_moved':(o.authority||o.recovery)?'source_moved':o.counts?'count_drift':null;

// ---- the object reader contract -----------------------------------------------------------------------------------------------------------------------------------------------------------
// readObject(key,{maxBytes}) -> null | {bytes:number, text:string|null}; `text` is null when `bytes>maxBytes` (checked by the reader before it allocates). Actual bytes are accounted either way.
class BudgetError extends LoaderError{}
async function readBounded(ctx,key){
 const lim=ctx.limits,work=ctx.work,film=ctx.film;
 if(film&&film.objects>=lim.maxFilmBodies)throw new BudgetError('film_budget','objects');
 work.objectReads++;if(film)film.objects++;
 let got;
 try{got=await ctx.readObject(key,{maxBytes:lim.maxBodyBytes});}catch{return {problem:'body_missing',unreadable:true};}
 if(got==null)return {missing:true};
 if(!plain(got)||!Number.isInteger(got.bytes)||got.bytes<0||(got.text!==null&&typeof got.text!=='string')||(typeof got.text==='string'&&bytesOf(got.text)!==got.bytes))return {problem:'object_reader_contract'};
 work.objectBytes+=got.bytes;ctx.passBytes+=got.bytes;
 if(film){film.bytes+=got.bytes;work.peak.filmBytes=Math.max(work.peak.filmBytes,film.bytes);work.peak.filmObjects=Math.max(work.peak.filmObjects,film.objects);if(film.bytes>lim.maxFilmBytes)throw new BudgetError('film_budget','bytes');}
 if(ctx.passBytes>lim.maxPassBytes)throw new BudgetError('pass_budget','bytes');
 if(got.bytes>lim.maxBodyBytes||got.text===null)return {problem:'body_too_large',bytes:got.bytes};
 return {text:got.text,bytes:got.bytes};
}
async function parseObject(ctx,key){
 const got=await readBounded(ctx,key);
 if(got.missing)return {missing:true};
 if(got.problem)return {problem:got.problem,unreadable:got.unreadable};
 let value;try{value=JSON.parse(got.text);}catch{return {problem:'body_unparseable'};}
 return value!==null&&typeof value==='object'&&!Array.isArray(value)?{value,bytes:got.bytes}:{problem:'body_unparseable'};
}
// a prediction (or any digest-addressed) body: the digest of its canonical JSON must equal the digest the row stores; cached per Film (a repeated reference of one Film is read once)
async function readVerified(ctx,key,digest){
 const cacheKey=key+'\u0000'+digest;
 if(ctx.film.cache.has(cacheKey)){ctx.work.cacheHits++;return ctx.film.cache.get(cacheKey);}
 const got=await parseObject(ctx,key);
 let answer;
 if(got.missing)answer={problem:'body_missing'};
 else if(got.problem)answer={problem:got.problem};
 else if(!HEX64.test(String(digest))||sha256Hex(canonicalJson(got.value))!==digest)answer={problem:'digest_mismatch'};
 else answer={body:got.value};
 ctx.film.cache.set(cacheKey,answer);
 return answer;
}
// a fingerprint content body at `fingerprints/<hash>.json`: digest verified like any body, then the LEGACY full-body identity (evidence included) and the owner it was written for
async function readFingerprintBody(ctx,key,objectKey,digest,hash){
 const got=await readVerified(ctx,objectKey,digest);
 if(!got.body)return {problem:got.problem==='body_missing'?'fingerprint_body_missing':got.problem};
 if(!fingerprintBodyIdentityOk(got.body,hash,'legacy_full_body')||(got.body.fingerprintHash!==undefined&&got.body.fingerprintHash!==hash))return {problem:'fingerprint_hash_mismatch'};
 if(got.body.filmId!==undefined&&got.body.filmId!==key)return {problem:'fingerprint_owner_mismatch'};
 return {body:got.body};
}

// ---- the real generation-record contract (src/enrichment.js generationRecordAcceptable) ------------------------------------------------------------------------------------------------
export const fingerprintGenerationKey=(key,hash,schema,prompt)=>'enrichment/films/'+encodeURIComponent(key)+'/fingerprint-generations/'+hash+'-s'+schema+'-p'+prompt+'.json';
function recordProblem(rec,key,hash,schema,prompt){
 if(!plain(rec)||Object.keys(rec).some(k=>!RECORD_KEYS.includes(k)))return 'generation_record_invalid';
 if(rec.filmId!==key||rec.fingerprintHash!==hash||rec.fingerprintSchemaVersion!==schema||rec.fingerprintPromptVersion!==prompt)return 'generation_record_mismatch';
 if(!stamp(rec.generatedAt)||!PRODUCED.includes(rec.produced))return 'generation_record_invalid';
 if(rec.fields!==undefined&&!(Array.isArray(rec.fields)&&rec.fields.every(f=>typeof f==='string')))return 'generation_record_invalid';
 if(rec.previous!==null&&!(plain(rec.previous)&&typeof rec.previous.fingerprintHash==='string'&&Number.isInteger(rec.previous.fingerprintSchemaVersion)&&Number.isInteger(rec.previous.fingerprintPromptVersion)))return 'generation_record_invalid';
 return null;
}
// The deterministic identity of a (holder, content hash, schema, prompt) CONTENT occurrence. It names what the stored facts identify; it is not a timestamp, a run or a proof that one committed event happened once.
// The observed occurrence STAMP is part of the identity (a restore or a same-content regeneration is another occurrence of the same content, not the same one); a stamp that is not known is `null`, never invented.
const occurrenceId=(key,hash,schema,prompt,generatedAt=null)=>sha256Hex(canonicalJson({v:2,kind:'legacy_generation',holder:String(key),fingerprintHash:String(hash),schema:schema??null,prompt:prompt??null,generatedAt:generatedAt??null}));
export const legacyGenerationEventId=occurrenceId;

// features_json of the legacy row is the committed record of the occurrence; it must agree with the row's own columns
function featuresOf(fp){
 let f;try{f=JSON.parse(fp.features_json);}catch{return {problem:'features_unreadable'};}
 if(!plain(f))return {problem:'features_unreadable'};
 if(f.fingerprintHash!==fp.fingerprint_hash||(f.fingerprintSchemaVersion!==undefined&&f.fingerprintSchemaVersion!==null&&f.fingerprintSchemaVersion!==fp.schema_version)||(f.fingerprintPromptVersion!==undefined&&f.fingerprintPromptVersion!==fp.prompt_version)||(f.generatedAt!==undefined&&f.generatedAt!==null&&f.generatedAt!==fp.generated_at))return {problem:'row_features_disagree'};
 if(f.fields!==undefined&&!(Array.isArray(f.fields)&&f.fields.every(x=>typeof x==='string')))return {problem:'features_unreadable'};
 return {value:f};
}

// ---- reference validation -----------------------------------------------------------------------------------------------------------------------------------------------------------------------
const POINTER_COLUMNS=[['taste_profile_version','tasteProfileVersion'],['taste_profile_hash','tasteProfileHash'],['fingerprint_hash','fingerprintHash'],['fingerprint_schema_version','fingerprintSchemaVersion'],['prediction_prompt_version','predictionPromptVersion'],['predicted_rating','predictedRating']];
const LINEAGE_COLUMNS=[['taste_profile_version','tasteProfileVersion'],['fingerprint_hash','fingerprintHash'],['predicted_rating','predictedRating']];
function refProblem(kind,row,payload){
 for(const [column,field] of kind==='pointer'?POINTER_COLUMNS:LINEAGE_COLUMNS)if(row[column]!=null&&payload[field]!==undefined&&row[column]!==payload[field])return 'row_body_disagree';
 if(row.display_json!==undefined&&row.display_json!==null){
  let display;try{display=JSON.parse(row.display_json);}catch{return 'display_unreadable';}
  if(!plain(display))return 'display_unreadable';
  for(const field of ['predictedRating','probability4Plus','confidence','tasteProfileHash','tasteProfileVersion','fingerprintHash','fingerprintSchemaVersion','predictionPromptVersion','filmId'])
   if(display[field]!==undefined&&payload[field]!==undefined&&canon(display[field])!==canon(payload[field]))return 'row_body_disagree';
 }
 return null;
}
const refOf=(kind,row)=>({kind,stamp:(kind==='pointer'?row.updated_at:row.replaced_at)??null,objectKey:row.r2_key,contentHash:row.content_sha256,row:Object.fromEntries(Object.entries(row).filter(([k])=>k!=='display_json'&&k!=='r2_key'&&k!=='content_sha256'))});

// ---- one fenced holder ------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// A key whose Film is not proven is never reconciled, so nothing is verified or read: the rows are handed over as typed source references (the declared digest stands for the version id and is NOT verified) so
// P4 reports every one as `fenced:*` and the inventory stays balanced. Repeated references of one declared digest are merged and counted.
function fencedHolderOf(ctx,key,rows,delta){
 const versions=new Map();
 const refs=[];
 if(rows.pointer)refs.push(refOf('pointer',rows.pointer));
 for(const row of rows.lineage)refs.push(refOf('lineage',row));
 for(const ref of refs){
  const id=String(ref.contentHash);
  if(versions.has(id)){versions.get(id).refs.push({kind:ref.kind,stamp:ref.stamp,objectKey:ref.objectKey,contentHash:ref.contentHash});delta.repeatedRefs++;continue;}
  versions.set(id,{versionId:id,source:{objectKey:ref.objectKey,contentHash:ref.contentHash},refs:[{kind:ref.kind,stamp:ref.stamp,objectKey:ref.objectKey,contentHash:ref.contentHash}],loaderProblem:'fenced_unread',boundGeneration:null});
 }
 const generations=[];
 if(rows.fingerprint){const fp=rows.fingerprint;generations.push({eventId:occurrenceId(key,fp.fingerprint_hash,fp.schema_version,fp.prompt_version,fp.generated_at),contentHash:fp.fingerprint_hash,schema:fp.schema_version,prompt:fp.prompt_version,produced:'unknown',basis:'unknown_legacy',evidenceKind:'observed_current',generatedAt:fp.generated_at??null,invalidatedAt:fp.invalidated_at??null,source:{objectKey:fp.r2_key,contentHash:fp.content_sha256},loaderProblem:'fenced_unread',importable:false,importBlock:'fenced_unread',promptSource:'recorded',producedFields:null,legacyRecord:null});}
 return {holder:{key,versions:[...versions.values()],generations},handedRows:{pointer:rows.pointer?1:0,lineage:rows.lineage.length,fingerprint:rows.fingerprint?1:0}};
}

// ---- one holder -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// rows: {pointer: row|null, lineage: [row], fingerprint: row|null} of one historical key. Returns the P4 holder and its accounting. Reads at most one body per distinct reference and per retained occurrence.
// What each generation carries for the importer (the shape of the G1 historical import writer): `importable` (an occurrence with its own committed stamp, produced `generated`/`partial`/`unknown`), `importBlock` (the typed reason it
// is evidence only), `promptSource` (`recorded`: the prompt version is the stored column, never defaulted here), `producedFields` (the partial field list, only when partial) and `legacyRecord` (the committed record as read).
// The ONE contract that decides `importable` (the shape the G1 historical import writer accepts for a generation, PR 1446 head b20e597 `importGenerationShape`, minus what only the repository can see): the loader derives
// `importable` from it and G1/G4 can run the same validator on what they receive. `null` means the shape is importable.
const iso=v=>typeof v==='string'&&Number.isFinite(Date.parse(v));
export function importGenerationProblem(g){
 if(!plain(g))return 'generation_unreadable';
 if(typeof g.eventId!=='string'||!g.eventId||g.eventId.length>300)return 'generation_identity';
 if(!HEX64.test(g.contentHash||''))return 'generation_content_hash';
 if(!plain(g.body))return 'generation_body_missing';
 if(g.body.fingerprintHash!==undefined&&g.body.fingerprintHash!==g.contentHash)return 'fingerprint_identity_mismatch';
 if(!fingerprintBodyIdentityOk(g.body,g.contentHash,'legacy_full_body'))return 'fingerprint_identity_mismatch';
 if(!posInt(g.schema)||!posInt(g.prompt))return 'generation_versions_invalid';
 if(!['recorded','defaulted_absent'].includes(g.promptSource)||(g.promptSource==='defaulted_absent'&&g.prompt!==1))return 'prompt_version_source';
 if(!['generated','partial','unknown'].includes(g.produced))return 'generation_produced';
 if(g.generatedAt!=null&&!iso(g.generatedAt))return 'generation_generated_at';
 if(g.produced!=='unknown'&&g.generatedAt==null)return 'generation_provenance_incomplete';
 if(g.producedFields!=null&&(g.produced!=='partial'||!Array.isArray(g.producedFields)))return 'generation_fields';
 if(g.produced==='partial'&&!Array.isArray(g.producedFields))return 'generation_partial_needs_fields';
 if(g.invalidatedAt!=null&&!iso(g.invalidatedAt))return 'generation_invalidated_at';
 if(g.legacyRecord!=null&&!plain(g.legacyRecord))return 'generation_legacy_record';
 return null;
}
function importFactsOf({produced,generatedAt,evidenceKind,problem,fields,legacyRecord}){
 let importBlock=null;
 if(problem)importBlock='evidence_failed';
 else if(evidenceKind==='first_immutable_record')importBlock='evidence_only_first_record';
 else if(produced==='restored')importBlock='produced_restored_not_importable';
 else if(produced!=='unknown'&&!stamp(generatedAt))importBlock='generated_at_missing';
 else if(produced==='partial'&&!(Array.isArray(fields)&&fields.every(f=>typeof f==='string')))importBlock='partial_fields_missing';
 return {importable:importBlock===null,importBlock,promptSource:'recorded',producedFields:produced==='partial'&&Array.isArray(fields)?fields:null,legacyRecord:legacyRecord??null};
}
// the typed disposition of one occurrence for the importer: the reason it is evidence only, else the shared contract validator on the complete generation
function finalizeImport(gen){
 if(gen.importable&&gen.body){const bad=importGenerationProblem(gen);if(bad){gen.importable=false;gen.importBlock=bad;}}
 return gen;
}
// a current occurrence is linked to a prediction version only when the stored stamps PROVE it: the row has not changed since the prediction was made. A current row whose stamp is YOUNGER than the prediction (a
// fingerprint-only regeneration or restore with identical content) or that has no stamp does not prove it.
function currentLinkProblem(current,payload){
 if(!current||!current.ok)return 'current_unproven';
 if(!stamp(current.generatedAt))return 'current_stamp_missing';
 if(!stamp(payload.generatedAt))return 'prediction_stamp_missing';
 return Date.parse(current.generatedAt)<=Date.parse(payload.generatedAt)?null:'current_younger_than_prediction';
}
async function holderOf(ctx,key,rows,delta,problems){
 const generations=new Map(),versions=new Map(),stubs=[];
 const addProblem=(code,ref)=>{problems.push({code,key,ref});inc(delta.problems,code);};
 const fp=rows.fingerprint;
 let current=null;     // the observed committed current occurrence
 let evidenceFailed=null;
 if(fp){
  const eventId=occurrenceId(key,fp.fingerprint_hash,fp.schema_version,fp.prompt_version,fp.generated_at);
  const feat=featuresOf(fp),got=await readFingerprintBody(ctx,key,fp.r2_key,fp.content_sha256,fp.fingerprint_hash);
  const produced=PRODUCED.includes(feat.value?.produced)?feat.value.produced:'unknown';
  const problem=got.problem||feat.problem||null;
  const gen={eventId,contentHash:fp.fingerprint_hash,schema:fp.schema_version,prompt:fp.prompt_version,produced,basis:'unknown_legacy',evidenceKind:'observed_current',identity:'legacy_full_body',generatedAt:fp.generated_at??null,invalidatedAt:fp.invalidated_at??null,source:{objectKey:fp.r2_key,contentHash:fp.content_sha256},
   ...importFactsOf({produced,generatedAt:fp.generated_at,evidenceKind:'observed_current',problem,fields:feat.value?.fields,legacyRecord:feat.value})};
  if(feat.value){if(feat.value.fields!==undefined)gen.fields=feat.value.fields;gen.previous=feat.value.previous??null;}
  if(got.body)gen.body=got.body;
  if(problem){gen.loaderProblem=problem;evidenceFailed=problem;addProblem(problem,fp.r2_key);}
  finalizeImport(gen);generations.set(eventId,gen);current={eventId,hash:fp.fingerprint_hash,schema:fp.schema_version,prompt:fp.prompt_version,generatedAt:fp.generated_at??null,ok:!problem};
 }
 const entries=[];
 if(rows.pointer)entries.push({kind:'pointer',row:rows.pointer});
 for(const row of rows.lineage)entries.push({kind:'lineage',row});
 for(const entry of entries){
  const row=entry.row,ref=refOf(entry.kind,row),got=await readVerified(ctx,ref.objectKey,ref.contentHash);
  const provenance={kind:ref.kind,stamp:ref.stamp,objectKey:ref.objectKey,contentHash:ref.contentHash,row:ref.row};
  const source={objectKey:ref.objectKey,contentHash:ref.contentHash};
  if(!got.body){
   // typed stub: the reference is kept (and counted) but carries no payload, so P4 cannot choose it and the Film is not reconciled on partial truth
   addProblem(got.problem,ref.objectKey);
   stubs.push({versionId:'unreadable:'+sha256Hex(canonicalJson({key,ref:ref.kind,stamp:ref.stamp,objectKey:ref.objectKey,contentHash:ref.contentHash})),source,refs:[provenance],loaderProblem:got.problem,boundGeneration:null});
   continue;
  }
  const payload=got.body,versionId=versionIdOfPayload(payload),problem=refProblem(ref.kind,row,payload);
  if(problem){provenance.problem=problem;addProblem(problem,ref.objectKey);}
  // a repeated reference keeps its own row facts; a problem of ANY reference of the version travels with the version (P4 keeps such a version unproven, whatever the first reference said)
  if(versions.has(versionId)){const prior=versions.get(versionId);prior.refs.push(provenance);delta.repeatedRefs++;if(problem&&!prior.loaderProblem)prior.loaderProblem=problem;continue;}
  // ADR 0035 section 1 and ADR 0245 section 2: a stored prediction with NO fingerprint prompt stamp reads as version 1. The body is not changed; a stamp that is present but invalid stays unproven.
  const hash=typeof payload.fingerprintHash==='string'&&payload.fingerprintHash?payload.fingerprintHash:null,schema=payload.fingerprintSchemaVersion,prompt=payload.fingerprintPromptVersion===undefined?1:payload.fingerprintPromptVersion;
  let bound=null,sourceProblem=null;
  if(hash&&posInt(schema)&&posInt(prompt)){
   // 1. a journal-proven occurrence specific to THIS version and reference, whatever the current row holds. No evidence at all falls through; contradictory or unavailable evidence does NOT (it is typed and the version stays
   //    unproven); 2. the current occurrence only when the stored stamps prove the link; 3. otherwise unbound
   const j=await journalOccurrence(ctx,{key,hash,schema,prompt,versionId,ref:provenance},generations,delta,addProblem);
   if(j.status==='bound')bound=j.id;
   else if(j.status!=='none')sourceProblem='journal_evidence_'+j.status;
   else{
    if(current&&current.hash===hash&&current.schema===schema&&current.prompt===prompt){
     const link=currentLinkProblem(current,payload);
     if(!link)bound=current.eventId;else addProblem('occurrence_unproven:'+link,hash);
    }
    if(!bound&&!(current&&current.hash===hash&&current.schema===schema&&current.prompt===prompt))await retainedRecord(ctx,key,hash,schema,prompt,generations,delta,addProblem);
   }
  }else addProblem('occurrence_unproven:prompt_or_schema_missing',ref.objectKey);
  const boundGen=bound?generations.get(bound):null;
  // an occurrence that is evidence only for the importer (a restoration is not a new occurrence) is kept exactly, bound by its reference, but the version is NON-EXECUTABLE: P4 never chooses it
  let executable=null;
  if(boundGen&&!boundGen.importable&&!boundGen.loaderProblem){executable='occurrence_not_executable:'+boundGen.importBlock;addProblem(executable,versionId);}
  let compatible;
  if(!problem&&!sourceProblem&&!executable&&boundGen&&!boundGen.loaderProblem){
   try{const verdict=await ctx.compatibility({key,payload,generation:boundGen});if(typeof verdict==='boolean')compatible=verdict;else addProblem('compatibility_unavailable',versionId);}
   catch{addProblem('compatibility_unavailable',versionId);}
  }else if(boundGen?.loaderProblem)addProblem('compatibility_unavailable',versionId);
  const version={versionId,outcome:{predictedRating:payload.predictedRating,probability4Plus:payload.probability4Plus,confidence:payload.confidence},payload,boundGeneration:bound,declared:declaredEvidenceOf(payload.confidenceAssessment),source,refs:[provenance]};
  if(compatible!==undefined)version.compatible=compatible;
  if(problem||sourceProblem||executable)version.loaderProblem=problem||sourceProblem||executable;
  versions.set(versionId,version);
 }
 const holder={key,versions:[...versions.values(),...stubs],generations:[...generations.values()]};
 // a current fingerprint whose evidence failed is a typed fact of the HOLDER, never a fabricated prediction version: P4 keeps the Film unavailable on it
 if(evidenceFailed)holder.sourceProblems=[{code:evidenceFailed,objectKey:fp.r2_key,contentHash:fp.content_sha256}];
 return {holder,handedRows:{pointer:rows.pointer?1:0,lineage:rows.lineage.length,fingerprint:fp?1:0}};
}
// Rebuilds the holder of ONE storage spelling from exact legacy ROWS ({fingerprint, pointer, lineage[]}, the shapes of the three legacy tables, as the P18 journal carries them) through the SAME reader as the inventory:
// every referenced immutable object is read by key and verified against its stored digest, so a row the journal names is never trusted without its object. Bounded by the same per-Film limits; no scan, no write.
export async function holderFromRows({readObject,compatibility,retained=null,limits},key,rows){
 if(typeof readObject!=='function'||typeof compatibility!=='function')throw new LoaderError('injection_required','readObject and compatibility');
 const ctx={db:null,readObject,compatibility,retained,limits:normalizeLimits(limits),pin:null,work:newWork(),film:{objects:0,bytes:0,cache:new Map()},passBytes:0};
 const delta=zeroCounts(),problems=[];
 const lineage=[...(rows.lineage||[])].sort((x,y)=>cmp(x.replaced_at,y.replaced_at));
 const out=await holderOf(ctx,key,{fingerprint:rows.fingerprint??null,pointer:rows.pointer??null,lineage},delta,problems);
 return {holder:out.holder,problems,counts:delta,work:ctx.work};
}
// The evidence a journal hook must return for ONE version reference. It is specific to the version and the reference (not only holder, hash, schema and prompt) and carries the typed source commit.
function journalEvidenceProblem(ev,{key,hash,schema,prompt,versionId,ref}){
 if(!plain(ev)||ev.evidenceKind!=='journal_proven')return 'shape';
 if(ev.holderKey!==key||ev.contentHash!==hash||ev.schema!==schema||ev.prompt!==prompt)return 'identity';
 if(ev.versionId!==versionId||!plain(ev.ref)||ev.ref.kind!==ref.kind||ev.ref.objectKey!==ref.objectKey||ev.ref.contentHash!==ref.contentHash)return 'reference';
 if(typeof ev.eventId!=='string'||!ev.eventId||ev.eventId.length>300)return 'event_id';
 if(!stamp(ev.generatedAt)||!PRODUCED.includes(ev.produced))return 'provenance';
 if(!['recorded','defaulted_absent'].includes(ev.promptSource)||(ev.promptSource==='defaulted_absent'&&prompt!==1))return 'prompt_source';
 if(ev.producedFields!=null&&!(ev.produced==='partial'&&Array.isArray(ev.producedFields)&&ev.producedFields.every(f=>typeof f==='string')))return 'produced_fields';
 if(ev.invalidatedAt!=null&&!stamp(ev.invalidatedAt))return 'invalidated_at';
 if(ev.legacyRecord!=null&&!plain(ev.legacyRecord))return 'legacy_record';
 if(!plain(ev.source)||typeof ev.source.journalKey!=='string'||!ev.source.journalKey||typeof ev.source.commitId!=='string'||!ev.source.commitId)return 'source';
 if(typeof ev.bodyDigest!=='string'||!HEX64.test(ev.bodyDigest))return 'body_digest';
 return null;
}
// The occurrence a version reference is bound to by a JOURNAL: only a verified, version- and reference-specific journal-proven occurrence binds. It is consulted before (and independently of) the current row, so real proof for an
// older occurrence with the same content binds too. No second journal scan: the evidence comes from the injected, trusted provider.
async function journalOccurrence(ctx,query,generations,delta,addProblem){
 if(!ctx.retained)return {status:'none'};
 let evidence;
 try{evidence=await ctx.retained(query);}catch{addProblem('journal_evidence_unavailable',query.hash);return {status:'unavailable'};}
 if(evidence==null)return {status:'none'};
 const bad=journalEvidenceProblem(evidence,query);
 if(bad){addProblem('journal_evidence_invalid',query.hash);return {status:'invalid'};}
 // a repeated event id must agree on the FULL occurrence facts, not only hash and stamp
 const facts=g=>({contentHash:g.contentHash,schema:g.schema,prompt:g.prompt,generatedAt:g.generatedAt??null,produced:g.produced,invalidatedAt:g.invalidatedAt??null});
 const claimed={contentHash:query.hash,schema:query.schema,prompt:query.prompt,generatedAt:evidence.generatedAt,produced:evidence.produced,invalidatedAt:evidence.invalidatedAt??null};
 if(generations.has(evidence.eventId)){
  const g=generations.get(evidence.eventId);
  let same=canon(facts(g))===canon(claimed);
  if(same&&g.evidenceKind==='journal_proven')same=canon({p:g.promptSource,f:g.producedFields,l:g.legacyRecord,d:g.source.contentHash,j:g.source.journalKey,c:g.source.commitId})===canon({p:evidence.promptSource,f:evidence.producedFields??null,l:evidence.legacyRecord??null,d:evidence.bodyDigest,j:evidence.source.journalKey,c:evidence.source.commitId});
  if(!same){addProblem('journal_evidence_invalid',query.hash);return {status:'invalid'};}
  return {status:'bound',id:evidence.eventId};
 }
 const body=await readFingerprintBody(ctx,query.key,fingerprintKey(query.key,query.hash),evidence.bodyDigest,query.hash);
 if(!body.body){addProblem(body.problem,fingerprintKey(query.key,query.hash));return {status:'unavailable'};}
 generations.set(evidence.eventId,finalizeImport({eventId:evidence.eventId,contentHash:query.hash,schema:query.schema,prompt:query.prompt,produced:evidence.produced,basis:'unknown_legacy',evidenceKind:'journal_proven',identity:'legacy_full_body',generatedAt:evidence.generatedAt,invalidatedAt:evidence.invalidatedAt??null,body:body.body,
  fields:evidence.producedFields??undefined,source:{objectKey:fingerprintKey(query.key,query.hash),contentHash:evidence.bodyDigest,journalKey:evidence.source.journalKey,commitId:evidence.source.commitId},
  ...importFactsOf({produced:evidence.produced,generatedAt:evidence.generatedAt,evidenceKind:'journal_proven',fields:evidence.producedFields,legacyRecord:evidence.legacyRecord}),promptSource:evidence.promptSource}));
 delta.retainedEvidence++;delta.derivedGenerations++;
 return {status:'bound',id:evidence.eventId};
}
// A retained immutable generation record (the FIRST creation of that (hash, schema, prompt)) is handed over as evidence of that kind and binds nothing: it can predate later same-content regenerations or restores
// committed under another stamp. A body without a record is content evidence only and is not handed over.
async function retainedRecord(ctx,key,hash,schema,prompt,generations,delta,addProblem){
 const recKey=fingerprintGenerationKey(key,hash,schema,prompt);
 if(ctx.film.cache.has('record\u0000'+recKey))return;
 ctx.film.cache.set('record\u0000'+recKey,true);
 const rec=await parseObject(ctx,recKey);
 if(rec.missing){addProblem('occurrence_unproven:no_record',hash);return;}
 if(rec.problem){addProblem(rec.problem==='body_missing'?'generation_record_unreadable':rec.problem,recKey);return;}
 const bad=recordProblem(rec.value,key,hash,schema,prompt);
 if(bad){addProblem(bad,recKey);return;}
 // the record links to the stored content body; the body digest is its canonical JSON digest, which this reader recomputes from the verified object itself
 const bodyGot=await parseObject(ctx,fingerprintKey(key,hash));
 if(bodyGot.missing||bodyGot.problem){addProblem(bodyGot.missing?'fingerprint_body_missing':bodyGot.problem,fingerprintKey(key,hash));return;}
 if(!fingerprintBodyIdentityOk(bodyGot.value,hash,'legacy_full_body')||(bodyGot.value.fingerprintHash!==undefined&&bodyGot.value.fingerprintHash!==hash)){addProblem('fingerprint_hash_mismatch',fingerprintKey(key,hash));return;}
 if(bodyGot.value.filmId!==undefined&&bodyGot.value.filmId!==key){addProblem('fingerprint_owner_mismatch',fingerprintKey(key,hash));return;}
 const id=occurrenceId(key,hash,schema,prompt,null)+':first_record';
 if(generations.has(id))return;
 generations.set(id,{eventId:id,contentHash:hash,schema,prompt,produced:rec.value.produced,basis:'unknown_legacy',evidenceKind:'first_immutable_record',identity:'legacy_full_body',generatedAt:null,recordedAt:rec.value.generatedAt,invalidatedAt:null,fields:rec.value.fields,previous:rec.value.previous,body:bodyGot.value,
  source:{objectKey:fingerprintKey(key,hash),contentHash:sha256Hex(canonicalJson(bodyGot.value)),recordKey:recKey},...importFactsOf({produced:rec.value.produced,generatedAt:null,evidenceKind:'first_immutable_record',fields:rec.value.fields,legacyRecord:rec.value})});
 delta.derivedGenerations++;
 addProblem('occurrence_unproven:first_record_only',hash);
}

// ---- pages ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
const POINTER_SQL='SELECT film_id, taste_profile_version, taste_profile_hash, fingerprint_hash, fingerprint_schema_version, prediction_prompt_version, predicted_rating, r2_key, content_sha256, updated_at, display_json FROM prediction_pointer WHERE film_id IN (SELECT value FROM json_each(?)) ORDER BY film_id LIMIT ?';
const LINEAGE_SQL='SELECT film_id, replaced_at, predicted_rating, taste_profile_version, fingerprint_hash, r2_key, content_sha256, display_json FROM prediction_lineage WHERE film_id IN (SELECT value FROM json_each(?)) ORDER BY film_id, replaced_at LIMIT ?';
const FINGERPRINT_SQL='SELECT film_id, fingerprint_hash, schema_version, prompt_version, generated_at, invalidated_at, r2_key, content_sha256, features_json FROM prediction_fingerprint WHERE film_id IN (SELECT value FROM json_each(?)) ORDER BY film_id LIMIT ?';
// Each table is read on its own key index; the page keys are the smallest `pageKeys` distinct keys of the union, which are all within the first `pageKeys` keys of each table. No statement reads a collection suffix;
// the lineage statement seeks the next distinct key.
export const KEY_STATEMENTS=Object.freeze([
 'SELECT film_id AS key FROM prediction_pointer WHERE film_id>? ORDER BY film_id LIMIT ?',
 // the distinct keys of the lineage by index seeks (one seek per distinct key, never a visit of a duplicate row): the work does not grow with the length of one Film's lineage
 'WITH RECURSIVE k(key) AS (SELECT min(film_id) FROM prediction_lineage WHERE film_id>? UNION ALL SELECT (SELECT min(film_id) FROM prediction_lineage WHERE film_id>k.key) FROM k WHERE k.key IS NOT NULL LIMIT ?) SELECT key FROM k WHERE key IS NOT NULL',
 'SELECT film_id AS key FROM prediction_fingerprint WHERE film_id>? ORDER BY film_id LIMIT ?']);
async function pageKeys(ctx,cursor){
 const all=new Set();
 for(const sql of KEY_STATEMENTS)for(const r of await many(ctx.work,ctx.db,sql,[cursor??'',ctx.limits.pageKeys]))all.add(r.key);
 return [...all].sort(cmp).slice(0,ctx.limits.pageKeys);
}
async function readRows(ctx,keys){
 const list=JSON.stringify(keys),cap=ctx.limits.maxRowsPerStatement;
 const out={pointer:new Map(),lineage:new Map(),fingerprint:new Map()};
 let total=0;
 const before=ctx.work.sqlBytes;
 for(const [name,sql] of [['pointer',POINTER_SQL],['lineage',LINEAGE_SQL],['fingerprint',FINGERPRINT_SQL]]){
  const rows=await many(ctx.work,ctx.db,sql,[list,cap+1]);
  // the byte allowance of a page is enforced at the earliest boundary there is: right after each statement returned (the rows are already materialized by the database client, so this bounds the NEXT statements and
  // the page's own allocations; it is a measured allowance, not a proof of a peak memory bound), and the measured peak is reported
  const pageBytes=ctx.work.sqlBytes-before;ctx.work.peak.pageSqlBytes=Math.max(ctx.work.peak.pageSqlBytes,pageBytes);
  if(pageBytes>ctx.limits.maxPageSqlBytes)throw new LoaderError('page_sql_budget',pageBytes+' bytes exceed '+ctx.limits.maxPageSqlBytes);
  if(rows.length>cap)throw new LoaderError('page_row_budget',name+' rows exceed '+cap+' for '+keys.length+' keys');
  total+=rows.length;
  for(const row of rows){
   if(name==='lineage'){if(!out.lineage.has(row.film_id))out.lineage.set(row.film_id,[]);out.lineage.get(row.film_id).push(row);}
   else out[name].set(row.film_id,row);
  }
 }
 ctx.work.peak.pageRows=Math.max(ctx.work.peak.pageRows,total);
 return out;
}
const rowsOfKey=(rows,key)=>({pointer:rows.pointer.get(key)??null,lineage:rows.lineage.get(key)??[],fingerprint:rows.fingerprint.get(key)??null});
const hasRows=r=>!!r.pointer||r.lineage.length>0||!!r.fingerprint;

// ---- the checkpoint -----------------------------------------------------------------------------------------------------------------------------------------------------------------------------
const zeroCounts=()=>({keys:{seen:0,fenced:0,owned:0,deferred:0},items:{films:0,fencedKeys:0},rows:{handed:{pointer:0,lineage:0,fingerprint:0}},repeatedRefs:0,retainedEvidence:0,derivedGenerations:0,stubs:0,attribution:0,problems:{}});
function addCounts(into,delta){
 for(const k of ['seen','fenced','owned','deferred'])into.keys[k]+=delta.keys?.[k]??0;
 for(const k of ['films','fencedKeys'])into.items[k]+=delta.items?.[k]??0;
 for(const t of TABLES)into.rows.handed[t]+=delta.rows?.handed?.[t]??0;
 for(const k of ['repeatedRefs','retainedEvidence','derivedGenerations','stubs','attribution'])into[k]+=delta[k]??0;
 for(const [k,v] of Object.entries(delta.problems||{}))inc(into.problems,k,v);
}
// only the limits that can change WHAT is handed over bind a checkpoint; pass and control budgets (maxPassBytes, queue and intent budgets) only decide where a run stops, so a resume may raise them
const OUTPUT_LIMITS=['pageKeys','maxRowsPerStatement','maxBodyBytes','maxSpellings','maxFilmBodies','maxFilmBytes'];
const limitsDigest=limits=>sha256Hex(canonicalJson(Object.fromEntries(OUTPUT_LIMITS.map(k=>[k,limits[k]]))));
const checkpointDigest=cp=>{const {digest:_d,...rest}=cp;return sha256Hex(canonicalJson(rest));};
export function loaderCheckpointOf({pinDigest,limits,cursor,counts,chain}){
 const cp={v:1,loaderVersion:LOADER_VERSION,pinDigest,limitsDigest:limitsDigest(limits),cursor:cursor??null,counts:clone(counts),chain};
 return {...cp,digest:checkpointDigest(cp)};
}
// A resume point must be exactly what a pass produced: self-digest, loader version, the same pin and the same limits.
export function verifyLoaderCheckpoint(cp,{pinDigest,limits}){
 if(!plain(cp)||cp.v!==1||cp.loaderVersion!==LOADER_VERSION||typeof cp.digest!=='string'||checkpointDigest(cp)!==cp.digest)return 'checkpoint_invalid';
 if(cp.pinDigest!==pinDigest)return 'checkpoint_pin_mismatch';
 if(cp.limitsDigest!==limitsDigest(limits))return 'checkpoint_limits_mismatch';
 return null;
}
// the composite of `dryRun`: the loader checkpoint and the P4 report taken at the same handoff boundary
export function dryRunCheckpointOf(loader,p4){
 const cp={v:1,loader,p4};
 return {...cp,digest:checkpointDigest(cp)};
}
export function verifyDryRunCheckpoint(cp,context){
 if(!plain(cp)||cp.v!==1||typeof cp.digest!=='string'||checkpointDigest(cp)!==cp.digest||!plain(cp.p4))return 'checkpoint_invalid';
 return verifyLoaderCheckpoint(cp.loader,context);
}

// createInventory({db, readObject, resolve, spellingsOf, compatibility, pin, retained?, limits?, resume?, maxPages?, onPageAcked?}) -> {items, report}
//  items:  an async iterable of P4 items {film, holders, loader}, consumable by `reconcileCorpus`. A fenced key is `{film:null, holders:[holder]}`; a proven Film is `{film, holders:[every spelling with rows]}`.
//  report(): the accounting snapshot (valid while the pass runs). `status`: `running` | `complete` | `holdpoint` (maxPages or the pass byte budget) | `resource_limited` | `read_failed` | `pin_moved`.
//  `checkpoint` (committed at page boundaries only) and `counts` (committed) are what a resume continues from; `work` is the accounting of THIS run's reads (statements, bytes, objects, peaks).
export function createInventory(options){
 const {db,readObject,resolve,spellingsOf,compatibility,retained=null,resume=null,maxPages=Infinity,onPageAcked=null}=options||{};
 for(const [name,fn] of [['readObject',readObject],['resolve',resolve],['spellingsOf',spellingsOf],['compatibility',compatibility]])if(typeof fn!=='function')throw new LoaderError('injection_required',name);
 if(!db||typeof db.prepare!=='function')throw new LoaderError('injection_required','db');
 if(maxPages!==Infinity&&!posInt(maxPages))throw new LoaderError('limits_invalid','maxPages');
 if(options.after!==undefined||options.seedDigest!==undefined)throw new LoaderError('resume_requires_checkpoint','`after` and `seedDigest` are replaced by `resume`');
 const limits=normalizeLimits(options.limits),pin=pinOf(options.pin);
 // the comparison inputs (registry, target, profile, mode, rule options, metadata provider) are pinned with the source: the provider must carry the SAME pin the checkpoint binds, so a resume under another
 // comparison context is refused instead of combining decisions of two contexts
 if(typeof compatibility.pin!=='string'||compatibility.pin!==pin.comparison)throw new LoaderError('comparison_pin_mismatch','the compatibility provider pin must equal pin.comparison');
 let counts=zeroCounts(),chain=sha256Hex('legacy-holder-inventory:'+LOADER_VERSION+':'+pin.digest),cursor=null;
 if(resume!==null){
  const bad=verifyLoaderCheckpoint(resume,{pinDigest:pin.digest,limits});
  if(bad)throw new LoaderError(bad);
  counts=clone(resume.counts);chain=resume.chain;cursor=resume.cursor;
 }
 const work=newWork();
 const state={status:'running',reason:null,pages:0,opening:null,closing:null,coverage:{proven:false,problem:'incomplete'},balance:null,resumedFrom:resume?resume.digest:null};
 const ctx={db,readObject,compatibility,retained,limits,pin,work,film:null,passBytes:0};
 const stop=(status,reason)=>{state.status=status;state.reason=reason;};
 const resolveOf=key=>{try{const r=resolve(key);return plain(r)?r:{fence:'identity_unproven'};}catch{return {fence:'identity_unproven'};}};
 // the alias set of the Film of `key`: it must be obtainable, must contain the key, and every spelling must resolve to the SAME Film; anything else is a typed fence of this key, never a reduced set
 function aliasesOf(key,filmId){
  let list;try{list=spellingsOf(filmId);}catch{return {fence:'identity_unproven',reason:'spellings_unavailable'};}
  if(!Array.isArray(list)||list.some(s=>typeof s!=='string'||!s))return {fence:'identity_unproven',reason:'spellings_unavailable'};
  list=[...new Set(list)].sort(cmp);
  if(!list.includes(key))return {fence:'identity_unproven',reason:'alias_incomplete'};
  if(list.length>limits.maxSpellings)return {budget:'spellings_budget'};
  for(const s of list){if(s===key)continue;const x=resolveOf(s);if(x.fence||x.filmId!==filmId)return {fence:'identity_conflict',reason:'alias_conflict'};}
  return {list};
 }
 const filmCtx=()=>({objects:0,bytes:0,cache:new Map()});

 async function* items(){
  // opening observation: the pass starts only against the pinned source
  try{const o=await observe(ctx);state.opening={authority:o.authority,recovery:o.recovery,counts:o.counts,mapping:o.mapping,comparison:o.comparison};
   if(coverageProblemOf(o)){stop('pin_moved',coverageProblemOf(o));return;}}
  catch(error){stop('read_failed',error?.code||(error?.name==='BudgetExceeded'?'budget_exceeded':'opening_read_failed'));return;}
  let pages=0;
  while(true){
   if(pages>=maxPages){stop('holdpoint','max_pages');return;}
   if(ctx.passBytes>=limits.maxPassBytes){stop('holdpoint','pass_byte_budget');return;}
   let keys;
   try{keys=await pageKeys(ctx,cursor);}catch(error){stop('read_failed',error?.code||(error?.name==='BudgetExceeded'?'budget_exceeded':'keys_unreadable'));return;}
   if(!keys.length)break;
   // attribution first, then one row read for every key the page needs (the page keys plus the other spellings of their Films)
   const resolved=new Map();
   let overBudget=null;
   for(const key of keys){
    const r=resolveOf(key);
    if(r.fence||typeof r.filmId!=='string'||!r.filmId){resolved.set(key,{fence:r.fence??'identity_unproven',reason:r.fence?'resolver_fence':'resolver_unproven'});continue;}
    const a=aliasesOf(key,r.filmId);
    if(a.budget){overBudget=a.budget;break;}
    resolved.set(key,a.fence?{fence:a.fence,reason:a.reason}:{filmId:r.filmId,list:a.list});
   }
   if(overBudget){stop('resource_limited',overBudget);return;}
   const wanted=[...new Set([...keys,...[...resolved.values()].flatMap(r=>r.list||[])])].sort(cmp);
   let rows;
   try{rows=await readRows(ctx,wanted);}
   catch(error){
    if(error instanceof LoaderError&&(error.code==='page_row_budget'||error.code==='page_sql_budget')){stop('resource_limited',error.code+(keys.length===1?':single_key':''));return;}
    stop('read_failed',error?.code||'rows_unreadable');return;
   }
   // optional read-ahead of the stored bodies this page names; the bounded reads below stay the only verification
   if(typeof readObject.readAhead==='function')await readObject.readAhead(wanted.flatMap(key=>{const r=rowsOfKey(rows,key);return [r.fingerprint,r.pointer,r.lineage].flat().filter(Boolean).map(row=>row.r2_key).filter(k=>typeof k==='string');}),{maxBytes:limits.maxBodyBytes});
   // a page is committed only when its LAST item was handed over and the consumer returned from it
   const pageCounts=zeroCounts();let pageChain=chain;
   for(const key of keys){
    const delta=zeroCounts();delta.keys.seen=1;
    const r=resolved.get(key),problems=[];
    let item=null;
    if(r.fence){
     delta.keys.fenced=1;delta.items.fencedKeys=1;
     // a Film whose forward and reverse attribution disagree (an incomplete inverse, a failing lookup, a conflicting alias) may already have been handed over complete under another spelling: the pass cannot certify its coverage
     if(['alias_incomplete','alias_conflict','spellings_unavailable'].includes(r.reason))delta.attribution=1;
     const {holder,handedRows}=fencedHolderOf(ctx,key,rowsOfKey(rows,key),delta);
     item={film:null,holders:[holder],loader:{ownerKey:key,fenced:r.fence,reason:r.reason},handedRows};
    }else{
     const withRows=r.list.filter(s=>hasRows(rowsOfKey(rows,s))),owner=withRows[0]??key;
     if(owner!==key){delta.keys.deferred=1;}
     else{
      delta.keys.owned=1;delta.items.films=1;
      ctx.film=filmCtx();
      try{
       const holders=[],total={pointer:0,lineage:0,fingerprint:0};
       for(const s of withRows){const h=await holderOf(ctx,s,rowsOfKey(rows,s),delta,problems);holders.push(h.holder);for(const t of TABLES)total[t]+=h.handedRows[t];}
       item={film:r.filmId,holders,loader:{ownerKey:key,spellings:withRows,problems},handedRows:total};
      }catch(error){
       ctx.film=null;
       if(error instanceof BudgetError){
        if(error.code==='pass_budget'){stop(state.pages>0||pages>0?'holdpoint':'resource_limited','pass_byte_budget');return;}
        stop('resource_limited','film_budget:'+error.message.split(': ')[1]+':'+key);return;
       }
       state.detail=String(error?.message??error).slice(0,200);stop('read_failed',error?.code||'film_unreadable');return;
      }
      ctx.film=null;
     }
    }
    if(item){
     const {handedRows,...rest}=item;
     for(const t of TABLES)delta.rows.handed[t]+=handedRows[t];
     delta.stubs=rest.holders.reduce((n,h)=>n+h.versions.filter(v=>v.loaderProblem&&!v.payload).length,0);
     yield rest;
     // the consumer has returned from this item: it is handed over
     pageChain=sha256Hex(pageChain+'|'+canonicalJson({film:rest.film,facts:rawFactsOf(rest)}));
    }
    addCounts(pageCounts,delta);
   }
   addCounts(counts,pageCounts);chain=pageChain;cursor=keys[keys.length-1];pages++;state.pages=pages;
   if(onPageAcked)await onPageAcked({cursor,counts:clone(counts),chain});
  }
  stop('complete',null);
  // closing observation against the SAME pin
  try{
   const c=await observe(ctx,{closing:true});
   // Close identity pin (same construction as sourcePinOf / token.source). Distinct from observedDigest, the loader chain.
   const closePin=sourcePinOf(c.at,ctx.pin.mappingDigest,ctx.pin.comparison);
   state.closing={authority:c.authority,recovery:c.recovery,counts:c.counts,mapping:c.mapping,comparison:c.comparison,inventoryDigest:closePin.inventoryDigest,comparisonPin:ctx.pin.comparison};
   const problem=coverageProblemOf(c)||(counts.attribution>0?'attribution_incomplete':null);
   const expected=ctx.pin.identity.counts,observed=counts.rows.handed;
   state.coverage={proven:problem===null,problem,journalCoverage:problem==='source_moved'?'unproven_by_loader':null};
   state.balance={expected:clone(expected),observed:clone(observed),equal:TABLES.every(t=>expected[t]===observed[t]),asserted:problem===null};
  }catch{state.coverage={proven:false,problem:'closing_read_failed'};state.balance={expected:clone(ctx.pin.identity.counts),observed:clone(counts.rows.handed),equal:null,asserted:false};}
 }
 return {items:items(),report:()=>({loaderVersion:LOADER_VERSION,status:state.status,reason:state.reason,detail:state.detail??null,pages:state.pages,cursor,pinDigest:pin.digest,resumedFrom:state.resumedFrom,
  counts:clone(counts),keys:clone(counts.keys),items:clone(counts.items),rows:{handed:clone(counts.rows.handed)},repeatedRefs:counts.repeatedRefs,retainedEvidence:counts.retainedEvidence,derivedGenerations:counts.derivedGenerations,
  attributionIssues:counts.attribution,stubs:counts.stubs,problems:clone(counts.problems),observedDigest:chain,opening:state.opening,closing:state.closing,coverage:clone(state.coverage),balance:state.balance?clone(state.balance):null,
  checkpoint:loaderCheckpointOf({pinDigest:pin.digest,limits,cursor,counts,chain}),work:clone(work),limits:{...limits}})};
}

// ---- the ADR 0035 compatibility provider -----------------------------------------------------------------------------------------------------------------------------------------------
// ruleCompatibility({evaluate, registry, target, profile, mode, options, genresOf}) wraps the REAL `predictionTransitionCompatibility(prediction, fingerprint, metadata, profile, registry, target, mode, options)` of
// src/domain/fingerprint-compatibility.js (a plain script, so the caller supplies the function it loaded) with PINNED inputs: the provider's `pin` is the digest of registry, target, profile and mode. A verdict of
// `current` or `compatible` is `true`, `stale` is `false`, anything else is an absent fact. No second rule is implemented here.
// The pin covers EVERY input that decides the verdict: registry, target, profile, mode, the rule options (their data; a function is recorded as present), the revision of the metadata (genre) snapshot `genresOf` reads
// and the contract version of the evaluator and of the options' functions (`optionsContract`, `evaluatorVersion`). The caller names the immutable observation those facts come from at this trusted seam; no function text is
// hashed and no corpus-wide map is built. `metadataRevision` may be a function so the provider can be re-read (`readPin`) and compared across a pass or a resume.
// The options the evaluator sees are an immutable SNAPSHOT taken here (plain data deep-copied and frozen, functions kept by reference and recorded as `[function]` in the pin): replacing or editing the caller's options
// object during a pass can neither change the verdict nor leave the pin stale. `assessorContract` is the trusted version of the P4 quality assessor `dryRun` is given (`assess.contract` must equal it).
const snapshotOf=v=>{if(Array.isArray(v))return Object.freeze(v.map(snapshotOf));if(v&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype)return Object.freeze(Object.fromEntries(Object.entries(v).map(([k,x])=>[k,snapshotOf(x)])));return v;};
const pinDataOf=v=>{if(typeof v==='function')return '[function]';if(Array.isArray(v))return v.map(pinDataOf);if(v&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype)return Object.fromEntries(Object.entries(v).map(([k,x])=>[k,pinDataOf(x)]));return v;};
export function ruleCompatibility({evaluate,registry,target,profile,mode,options,genresOf=()=>[],optionsContract,evaluatorVersion,metadataRevision,assessorContract}){
 if(typeof evaluate!=='function')throw new LoaderError('injection_required','evaluate');
 for(const [name,v] of [['optionsContract',optionsContract],['evaluatorVersion',evaluatorVersion],['assessorContract',assessorContract]])if(typeof v!=='string'||!v)throw new LoaderError('injection_required',name);
 const revisionNow=()=>typeof metadataRevision==='function'?metadataRevision():metadataRevision;
 if(typeof revisionNow()!=='string'||!revisionNow())throw new LoaderError('injection_required','metadataRevision');
 const optionsSnapshot=snapshotOf(options||{}),optionsData=pinDataOf(optionsSnapshot);
 const pinNow=()=>sha256Hex(canonicalJson({registry,target,profile,mode,options:optionsData,optionsContract,evaluatorVersion,assessorContract,metadataRevision:revisionNow()}));
 const provider=async({key,payload,generation})=>{
  const fingerprint={...generation.body,fingerprintHash:generation.contentHash,fingerprintSchemaVersion:generation.schema,fingerprintPromptVersion:generation.prompt,invalidatedAt:generation.invalidatedAt??null};
  const prediction={tasteProfileVersion:payload.tasteProfileVersion,tasteProfileHash:payload.tasteProfileHash,fingerprintHash:payload.fingerprintHash,fingerprintSchemaVersion:payload.fingerprintSchemaVersion,predictionPromptVersion:payload.predictionPromptVersion};
  const verdict=evaluate(prediction,fingerprint,{genres:genresOf(key)??[]},profile,registry,target,mode,optionsSnapshot);
  return verdict?.outcome==='current'||verdict?.outcome==='compatible'?true:verdict?.outcome==='stale'?false:undefined;
 };
 provider.assessorContract=assessorContract;
 provider.pin=pinNow();
 // the provider re-read: a moved metadata revision between the pin and now is movement of the comparison context
 provider.readPin=async()=>pinNow();
 return provider;
}

// ---- control state (retry or hold, recovery revision and intents) ----------------------------------------------------------------------------------------------------------------------
// Keys are historical spellings; the P4 `mapControlRecords` maps them to `film.id` (equal records of several spellings collapse, differing ones are ambiguous with every source, a fenced key maps to nothing).
// `identity` (optional) is the pinned inventory identity: the queue generation of the chunks must equal it and the authority and recovery revision are compared again at the end.
const validRetry=r=>plain(r)&&Number.isInteger(r.attempts)&&r.attempts>=0&&(r.retryAt===undefined||typeof r.retryAt==='number')&&(r.kind===undefined||typeof r.kind==='string')&&(r.scope===undefined||typeof r.scope==='string');
const queueAgg=work=>db=>many(work,db,'SELECT count(*) AS n, min(seq) AS minSeq, max(seq) AS maxSeq, min(generation) AS minGen, max(generation) AS maxGen, sum(length(CAST(chunk_text AS BLOB))) AS bytes FROM prediction_queue');
const authorityNow=(work,db)=>many(work,db,'SELECT mode, generation, queue_generation AS queueGeneration FROM prediction_domain_authority WHERE id=1');
export async function loadControlState({db,resolve,limits={},pin=null}){
 const lim=normalizeLimits(limits),work=newWork();
 // control state is a PINNED inventory taken under the SAME pin as the holder inventory: the identity (queue generation, authority, recovery revision) and the mapping observation (digest and its re-read) are mandatory.
 // After a successful pin remint (`mappingStartObserved`) the start check is that observation; otherwise the mapping is reminted at the start. The close remint always runs.
 const pinned=pinOf(pin),identity=pinned.identity;
 // digest inequality is `mapping_moved`; a throw from the re-read is `mapping_read_failed`, never movement
 const mappingNow=async()=>{try{return String(await pinned.readMappingDigest())!==pinned.mappingDigest?'mapping_moved':null;}catch{return 'mapping_read_failed';}};
 // a successful inventory pin already reminted; that observation is the start mapping check. Do not remint again here. The close remint still runs.
 const startProblem=pinned.mappingStartObserved?null:await mappingNow();
 const accounting={mappingDigest:pinned.mappingDigest,queueDecodes:0,queueChunks:0,queueBytes:0,queueGeneration:null,retryRecords:0,recoveryRevision:null,intentRows:0,intentPages:0,cohortRows:0,statements:0,sqlBytes:0,controlBytes:0,problems:[],notInventoried:[...NOT_INVENTORIED]};
 const out={retry:null,recovery:null,accounting};
 if(startProblem){accounting.problems.push(startProblem);return out;}
 const problem=code=>{if(!accounting.problems.includes(code))accounting.problems.push(code);};
 const overBytes=()=>work.sqlBytes>lim.maxControlBytes;
 // ---- the queue document: an exact pinned read. The aggregate proves contiguity, one generation, the pinned generation and the size BEFORE a chunk is materialized; the chunk read carries each chunk's generation, sequence and byte
 // length and is checked against it; and the authority and the aggregate are read AGAIN after the decode, so a replacement between the reads is a typed `queue_moved`, never a clean answer.
 try{
  const agg=(await queueAgg(work)(db))[0];
  const n=Number(agg?.n??0),auth0=(await authorityNow(work,db))[0];
  accounting.queueChunks=n;accounting.queueBytes=Number(agg?.bytes??0);accounting.queueGeneration=n?agg.minGen:null;
  if(!auth0||auth0.queueGeneration!==identity.authority.queueGeneration||auth0.generation!==identity.authority.generation||auth0.mode!==identity.authority.mode)problem('queue_generation_moved');
  else if(n===0)problem('queue_absent');
  else if(agg.minGen!==agg.maxGen)problem('queue_generation_mixed');
  else if(agg.minSeq!==0||agg.maxSeq!==n-1)problem('queue_chunks_gapped');
  else if(agg.minGen!==identity.authority.queueGeneration)problem('queue_generation_moved');
  else if(n>lim.maxQueueChunks)problem('queue_budget:chunks');
  else if(accounting.queueBytes>lim.maxQueueBytes)problem('queue_budget:bytes');
  else if(accounting.queueBytes>lim.maxControlBytes||overBytes())problem('control_byte_budget');
  else{
   const chunks=await many(work,db,'SELECT seq, generation, length(CAST(chunk_text AS BLOB)) AS bytes, chunk_text AS chunk FROM prediction_queue ORDER BY seq LIMIT ?',[n]);
   const exact=chunks.length===n&&chunks.every((c,i)=>c.seq===i&&c.generation===identity.authority.queueGeneration&&typeof c.chunk==='string'&&bytesOf(c.chunk)===c.bytes)&&chunks.reduce((t,c)=>t+c.bytes,0)===accounting.queueBytes;
   const agg1=(await queueAgg(work)(db))[0],auth1=(await authorityNow(work,db))[0];
   const stable=canon(agg1)===canon(agg)&&canon(auth1)===canon(auth0);
   if(!exact||!stable)problem('queue_moved');
   // the whole queue path (aggregates, authority and chunk rows) is inside the control byte allowance: past it nothing is decoded
   else if(overBytes())problem('control_byte_budget');
   else{
    accounting.queueDecodes=1;
    const text=chunks.map(c=>c.chunk).join('');
    let doc;try{doc=JSON.parse(text.startsWith(QUEUE_PREFIX)?text.slice(QUEUE_PREFIX.length):text);doc=decodeQueueDocument(doc);}catch{doc=undefined;problem('queue_unreadable');}
    // the accepted queue shape is a plain object; anything else (an array, null, a scalar) is unreadable, never an empty queue
    if(doc!==undefined&&!plain(doc)){problem('queue_unreadable');doc=undefined;}
    if(doc!==undefined){
     const retries=doc.retries;
     if(retries!==undefined&&!plain(retries))problem('retry_records_malformed');
     else{
      const entries=[],facts=[];let malformed=0;
      for(const [key,record] of Object.entries(retries??{})){
       if(!validRetry(record)){malformed++;facts.push({key,malformed:true,record:canon(record)});continue;}
       // the descriptor carries the EXACT record beside the journal parity fields, so two spellings are equal only when their full retry facts are equal (attempts, last run, ...)
       entries.push({key,record:{...retryRecordOf(record),record:clone(record)}});facts.push({key,malformed:false,record:clone(record)});
      }
      accounting.retryRecords=facts.length;
      if(malformed){problem('retry_record_malformed');accounting.malformedRetries=malformed;}
      const mapping=mapControlRecords(entries,{resolve});
      // `complete`: every stored record was read and valid; `mappingResolved`: no spelling is fenced and no Film has differing records (those are deferred to G4, never certified)
      out.retry={...mapping,facts,complete:malformed===0,mappingResolved:mapping.ambiguous.length===0&&mapping.fenced.length===0,deferred:[...mapping.fenced.map(f=>({key:f.key,reason:'fenced:'+f.fence})),...mapping.ambiguous.map(a=>({filmId:a.filmId,reason:'ambiguous_retry_records'}))]};
     }
    }
   }
  }
 }catch{problem('queue_read_failed');}
 // ---- recovery: the revision is read before AND after the bounded traversal of cohorts and intents; the traversal is budgeted as a whole (rows and bytes)
 try{
  const rev=await many(work,db,'SELECT revision FROM prediction_recovery_revision WHERE id=1');
  if(!rev.length)problem('recovery_revision_absent');
  else{
   const revision0=rev[0].revision;accounting.recoveryRevision=revision0;
   if(identity.recovery.installed===false||identity.recovery.revision!==revision0)problem('recovery_revision_moved');
   const entries=[],facts=[],conflicts=[],cohorts=[];let afterCohort='',afterCanon='',afterFilm='',afterC='',over=false;const canonicalOnly=new Set();
   // cohort rows, exactly as stored
   while(!over){
    const page=await many(work,db,'SELECT cohort_id AS cohortId, idempotency_key AS idempotencyKey, scope_hash AS scopeHash, request_digest AS requestDigest, mode, film_count AS filmCount, state, created_at AS createdAt, expires_at AS expiresAt, cancelled_at AS cancelledAt FROM prediction_recovery_cohort WHERE cohort_id>? ORDER BY cohort_id LIMIT ?',[afterC,lim.intentPage]);
    if(!page.length)break;
    accounting.cohortRows+=page.length;
    if(accounting.cohortRows>lim.maxIntentRows||overBytes()){over=true;problem(overBytes()?'control_byte_budget':'intent_budget');break;}
    cohorts.push(...page);afterC=page[page.length-1].cohortId;
    if(page.length<lim.intentPage)break;
   }
   while(!over){
    const page=await many(work,db,'SELECT cohort_id AS cohortId, film_id AS filmId, canonical_film_id AS canonicalFilmId, tmdb, lid, mode, prediction_token AS predictionToken, fingerprint_token AS fingerprintToken, state, created_at AS createdAt, expires_at AS expiresAt, closed_at AS closedAt FROM prediction_recovery_intent WHERE (cohort_id>? OR (cohort_id=? AND (canonical_film_id>? OR (canonical_film_id=? AND COALESCE(film_id,\'\')>?)))) ORDER BY cohort_id, canonical_film_id, COALESCE(film_id,\'\') LIMIT ?',[afterCohort,afterCohort,afterCanon,afterCanon,afterFilm,lim.intentPage]);
    if(!page.length)break;
    accounting.intentPages++;accounting.intentRows+=page.length;
    if(accounting.intentRows>lim.maxIntentRows||overBytes()){over=true;problem(overBytes()?'control_byte_budget':'intent_budget');break;}
    for(const row of page){
     // a canonical-only intent (no historical film_id, the staged G4-A shape) is keyed by its canonical Film: nothing is invented and no legacy spelling is guessed
     if(row.filmId==null){row.filmId=row.canonicalFilmId;canonicalOnly.add(row.canonicalFilmId);}
     const r=(()=>{if(canonicalOnly.has(row.filmId)&&row.filmId===row.canonicalFilmId)return {filmId:row.canonicalFilmId};try{return resolve(row.filmId);}catch{return {fence:'identity_unproven'};}})();
     // the exact full intent, tokens included, kept for the mapping and for a conflicting or fenced source alike
     const fact={key:row.filmId,canonicalFilmId:row.canonicalFilmId,cohortId:row.cohortId,tmdb:row.tmdb??null,lid:row.lid??null,mode:row.mode,state:row.state,tokens:{prediction:row.predictionToken,fingerprint:row.fingerprintToken??null},createdAt:row.createdAt,expiresAt:row.expiresAt,closedAt:row.closedAt??null};
     // the recorded canonical Film and the proven resolution of the historical spelling must agree; a contradiction is surfaced, never re-attributed by the old spelling alone
     if(!r.fence&&r.filmId!==row.canonicalFilmId){conflicts.push({...fact,resolvedFilmId:r.filmId});continue;}
     facts.push(fact);entries.push({key:row.filmId,record:{cohortId:row.cohortId,state:row.state,mode:row.mode,tokens:fact.tokens,canonicalFilmId:row.canonicalFilmId,tmdb:fact.tmdb,lid:fact.lid,createdAt:row.createdAt,expiresAt:row.expiresAt,closedAt:fact.closedAt}});
    }
    const last=page[page.length-1];afterCohort=last.cohortId;afterCanon=last.canonicalFilmId;afterFilm=canonicalOnly.has(last.filmId)&&last.filmId===last.canonicalFilmId?'':last.filmId;
    if(page.length<lim.intentPage)break;
   }
   if(!over){
    const rev1=await many(work,db,'SELECT revision FROM prediction_recovery_revision WHERE id=1');
    if(rev1[0]?.revision!==revision0)problem('recovery_revision_moved');
    // the closing revision read is inside the control byte allowance too
    if(overBytes())problem('control_byte_budget');
    const inventoryComplete=!accounting.problems.includes('recovery_revision_moved')&&!overBytes();
    // `inventoryComplete`: every cohort and intent row was read at one revision; `mappingResolved`: none contradicts its recorded canonical Film
    // the same historical Film may legitimately hold intents in several cohorts: they are separate inventory facts, so a Film is mapped WITHIN a cohort; a disagreement inside one cohort, a fenced spelling or a recorded canonical
    // Film that contradicts the resolution is an unresolved mapping, reported typed and deferred to G4, never certified
    const byCohort=new Map();for(const e of entries){if(!byCohort.has(e.record.cohortId))byCohort.set(e.record.cohortId,[]);byCohort.get(e.record.cohortId).push(e);}
    const intents={mapped:[],ambiguous:[],fenced:[]};
    for(const [cohortId,list] of [...byCohort].sort((a,b)=>cmp(a[0],b[0]))){const m=mapControlRecords(list,{resolve:key=>canonicalOnly.has(key)?{filmId:key}:resolve(key)});for(const k of ['mapped','ambiguous','fenced'])intents[k].push(...m[k].map(x=>({cohortId,...x})));}
    const deferred=[...conflicts.map(c=>({key:c.key,cohortId:c.cohortId,reason:'canonical_film_contradiction'})),...intents.fenced.map(f=>({key:f.key,cohortId:f.cohortId,reason:'fenced:'+f.fence})),...intents.ambiguous.map(a=>({filmId:a.filmId,cohortId:a.cohortId,reason:'ambiguous_intents'}))];
    const mappingResolved=deferred.length===0;
    out.recovery={revision:revision0,intents,facts,conflicts,cohorts,inventoryComplete,mappingResolved,deferred,complete:inventoryComplete&&mappingResolved};
   }
  }
 }catch(error){problem(/no such table/i.test(String(error?.message))?'recovery_not_installed':'recovery_read_failed');}

 // a failed closing observation (digest inequality, a throw from the re-read, or the closing reads left the byte allowance) withdraws every certified mapping: the raw facts stay for diagnosis, but no result can certify coverage or attribution
 const closingProblem=await mappingNow();
 if(closingProblem)problem(closingProblem);
 if(closingProblem||overBytes()){
  if(overBytes())problem('control_byte_budget');
  const why=closingProblem||'control_byte_budget';
  if(out.retry)out.retry={...out.retry,withdrawnMapped:out.retry.mapped,mapped:[],mappingResolved:false,complete:false,withdrawn:why};
  if(out.recovery)out.recovery={...out.recovery,intents:{...out.recovery.intents,withdrawnMapped:out.recovery.intents.mapped,mapped:[]},inventoryComplete:closingProblem?out.recovery.inventoryComplete:false,mappingResolved:false,complete:false,withdrawn:why};
 }
 accounting.statements=work.statements;accounting.sqlBytes=work.sqlBytes;accounting.controlBytes=work.sqlBytes;
 return out;
}

// ---- the integration contract with P4 and the P8 protocol ---------------------------------------------------------------------------------------------------------------------------------
// The dry run: the real P4 `reconcileCorpus` over the inventory, plus the loader report and the composite checkpoint taken at the last page boundary. Nothing is written. A consumer failure does not throw
// away the checkpoint: `error` is returned with the checkpoint of the last fully handed-over page.
export async function dryRun(options,{resolve,assess,onFilm=null,resume=null}){
 if(options.resolve!==undefined&&options.resolve!==resolve)throw new LoaderError('resolver_mismatch','the loader and the P4 comparison must use the same pinned resolution');
 const probe=pinOf(options.pin),limits=normalizeLimits(options.limits);
 // the assessor decides the P4 quality vector: its trusted contract version is part of the pinned comparison context
 if(typeof options.compatibility?.assessorContract!=='string'||!options.compatibility.assessorContract||assess?.contract!==options.compatibility.assessorContract)throw new LoaderError('assessor_contract_mismatch','assess.contract must equal the compatibility provider assessorContract');
 if(resume!==null){const bad=verifyDryRunCheckpoint(resume,{pinDigest:probe.digest,limits});if(bad)throw new LoaderError(bad);}
 const progress={};
 let acked=resume?resume.p4:null,ackedLoader=resume?resume.loader:null;
 const inventory=createInventory({...options,resolve,resume:resume?resume.loader:null,
  onPageAcked:async ack=>{acked=progress.snapshot?progress.snapshot():acked;ackedLoader=loaderCheckpointOf({pinDigest:probe.digest,limits,cursor:ack.cursor,counts:ack.counts,chain:ack.chain});}});
 let reconcile=null,error=null;
 try{reconcile=await reconcileCorpus(inventory.items,{resolve,assess,onFilm,resume:resume?resume.p4:null,progress});}
 catch(e){error=e;}
 const loader=inventory.report();
 return {reconcile,loader,error,checkpoint:ackedLoader&&acked?dryRunCheckpointOf(ackedLoader,acked):null};
}
// The counts the P8 operation binding and the typed baseline receipt take (`films`, `inventoried`, `recorded`, `unaccounted`, `fenced`, `unavailable`), or a typed refusal. They come from the P4 corpus accounting;
// the loader adds only what it independently knows. Coverage that is not proven (a moved source, drifted counts, a moved mapping, a failed closing read, an incomplete pass) is surfaced as a typed problem for G4 to
// resolve (journal replay for movement); it is never waived into an acceptable baseline.
export function baselineCountsOf({reconcile,loader}){
 if(!reconcile||!loader)return {counts:null,problem:'inputs_required'};
 if(loader.status!=='complete')return {counts:null,problem:'loader_incomplete',status:loader.status,reason:loader.reason,cursor:loader.cursor};
 const fenced=Object.values(reconcile.fenced||{}).reduce((a,b)=>a+b,0);
 const missing=loader.balance?.asserted&&!loader.balance.equal?TABLES.reduce((n,t)=>n+Math.abs((loader.balance.expected?.[t]??0)-(loader.balance.observed?.[t]??0)),0):0;
 const counts={films:reconcile.films,inventoried:reconcile.inventoried,recorded:reconcile.recorded,unaccounted:reconcile.unaccounted+missing,fenced,unavailable:reconcile.outcomes?.unavailable??0};
 const handed=TABLES.reduce((n,t)=>n+loader.rows.handed[t],0);
 // each stored row is one version or generation of the P4 input, minus the repeated references merged into one version, plus the generations derived from immutable objects (not rows)
 const expectedInventoried=handed-loader.repeatedRefs+loader.derivedGenerations+0;
 const extra={loaderRowsHanded:handed,repeatedRefs:loader.repeatedRefs,derivedGenerations:loader.derivedGenerations,attributionIssues:loader.attributionIssues??0,stubs:loader.stubs,problems:loader.problems,coverage:loader.coverage,inventoryDigest:loader.observedDigest,manifestDigest:reconcile.manifestDigest,pinDigest:loader.pinDigest,closeInventoryDigest:loader.closing?.inventoryDigest||null,closeComparison:loader.closing?.comparisonPin||null,notInventoried:[...NOT_INVENTORIED]};
 if(!loader.coverage?.proven)return {counts:null,problem:'loader_coverage_unproven',coverage:loader.coverage,extra};
 if(missing>0)return {counts,problem:'loader_rows_unbalanced',extra};
 if(expectedInventoried!==reconcile.inventoried)return {counts:{...counts,unaccounted:counts.unaccounted+Math.abs(expectedInventoried-reconcile.inventoried)},problem:'loader_p4_unbalanced',extra};
 return {counts,problem:null,extra};
}
