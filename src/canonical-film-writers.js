// AIR-374 P2a / ADR 0120 (accepted rules: title order, titleSource, sync clocks; the others still draft). Fenced canonical writers for the FILM-side producer GAPs of the producer adapters module:
// the identity overwrite (canonical_identity, original_title), film_metadata (set, merge, clear), film_sync_state (set, release), watchlist_film
// membership (set, clear), the film_dimension lifecycle rows (identity, metadata) and the EFFECTIVE localization row, which is materialised in the same
// batch as the automatic source write so the SQL of src/catalog-d1.js never sees a source with no effective value.
// Reached only after assertWritable (marker d1/open): in every state but open (r2, prepared, held, legacy, unreadable) it refuses before any database statement but the marker read; the enrichment projector
// that used to write below open was removed in AIR-537 slice 3, so no writer exists there. Nothing here reads R2, scores a Film or writes identity ids, aliases, credits, a fingerprint or a prediction.
// - planFilmFacts(snapshot,input) is PURE: it turns the stored rows of ONE Film and a caller's facts into statements and says what it skipped and why. The P6
//   differential harness ran it (and the projector) on one fixture. (Historical: the same rows came out as the removed projector's writeFilm for the same inputs; where the
//   canonical rule is stricter (never blank, never overwrite reviewed/owner, trusted-source precedence) the difference is the documented rule.)
// - writeFilmFacts(env,input) is the ONE fenced batch: the marker generation, the Film revision and the absence of a redirect are proven in the batch itself
//   (fenced.head / fenced.assertSql), the revision is bumped, and a lost fence or revision rolls it back whole (film_person_fence / film_person_revision_conflict).
// - Title provenance (owner-approved 11 Nov 2026; AIR-933 value-bound): the source of the stored original_title is kept in a DISTINCT key `titleSource` of film_dimension.identity.provenance_json.
//   Legacy shape {"source","at"} is rank-only (diagnostic unproven). Value-bound proof adds field:"original_title", value:<string matching film.original_title>, and for source=tmdb a trusted anchor {scheme:"tmdb",value}.
//   Every other provenance key is preserved; a row without the key reads as unranked. Same-rank same-value may attest once; identical attestation is idempotent; a title change replaces the whole carrier (no inherited obsolete proof).
// - Idempotency (owner decision 5): every call carries a stable requestId. Without a receipt table the replay is a no-op by CONTENT: if D1 already holds
//   exactly the rows the call would write (updated_at aside), no batch is opened. A durable per-request receipt for these writes would need a table beyond the
//   existing ones; that is documented in ADR 0120 and NOT added here (no migration in this change).
import {assertWritable,database,failed,many,one,readBatch,readWriterGate} from './film-person-authority.js';
import {fenced,metadataLocked,MUTATION_STATEMENT_CAP} from './canonical-mutations.js';
import {planFilmSearchIndexUnit} from './film-search-index-unit.js';
import {resolveFilmTitle} from './localization-sources.js';
import {planMetadataClear,planMetadataProvenance,readProvenance,emptyCounts} from './film-metadata-provenance.js';
import {attemptGenCapability,bumpFor,epgLineageOf,isMeasuredScope,measuredColumns,measuredTail,unmeasuredColumns} from './canonical-receipt-measure.js';
import {TITLE_SOURCE_ORDER,readTitleSource,titleSourceValueBound,sameTitleSourceCarrier} from './title-source-carrier.js';

export const FILM_FACTS_SOURCE_CAP=10;
// Owner-approved order (11 Nov 2026) for the selection/overwrite of original_title ONLY, highest first; it is not a ranking of any other field. A value of an unlisted source can fill an empty field but never overwrite anything.
export {TITLE_SOURCE_ORDER,readTitleSource,titleSourceValueBound,sameTitleSourceCarrier};
const TMDB_IDENTITY=/^tmdb:[1-9]\d{0,11}$/;
// ADR 0217 decision 8d: the spelling `film:tmdb:<n>` is a MINTING namespace, never proof of ownership.
const SPELLED_TMDB=/^film:tmdb:([1-9]\d{0,11})$/;
const SOURCE=/^[a-z][a-z0-9_]{0,39}$/;
const RESERVED=new Set(['owner','dictionary','reviewed']);
const ISO=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const DIM_COLUMNS='dimension,status,source,source_version,provenance_json,value,authority,last_error,failure_reason,retry_at,attempts,next_action,updated_at';
const plain=value=>!!value&&typeof value==='object'&&!Array.isArray(value);
const blank=value=>value===undefined||value===null||(typeof value==='string'&&value.trim()==='')||(Array.isArray(value)&&!value.length)||(plain(value)&&!Object.keys(value).length);
const json=value=>value==null?null:JSON.stringify(value);
const parse=text=>{if(text==null)return null;try{return JSON.parse(text);}catch{return null;}};
const instant=value=>{if(typeof value!=='string'||!ISO.test(value))return null;const ms=Date.parse(value);return Number.isFinite(ms)?new Date(ms).toISOString():null;};
// Machine-readable differences from the removed projector (AIR-537 slice 3) that the P6 differential harness must report as NAMED exceptions, never as parity.
export const P6_DIFFERENTIAL_EXCEPTIONS=Object.freeze([
 {id:'sync_null_clock_keeps_stored',status:'accepted',area:'film_sync_state',rule:'A missing or null clock in a partial sync update leaves the stored clock unchanged; clearing needs sync.clear or sync:null. The projector writes a missing clock as null.'},
 {id:'identity_provenance_title_source',status:'accepted',area:'film_dimension.identity.provenance_json',rule:'The canonical writer adds a titleSource key {source,at} when it writes original_title; the projector writes the provenance it is given.'},
 {id:'blank_never_overwrites',status:'accepted',area:'film, film_metadata, film_dimension localization',rule:'A blank incoming value keeps the stored one; the projector overwrites.'},
 {id:'reviewed_owner_rows_protected',status:'accepted',area:'film_dimension, film.original_title, film.canonical_identity',rule:'A reviewed or owner identity/lifecycle row is never replaced by an automatic write; the projector guards only localization.'},
 {id:'redirected_film_refused',status:'accepted',area:'watchlist_film and all film rows',rule:'A redirected Film is refused (film_person_redirect); the projector skips membership release silently.'},
]);
const titleSourceOf=row=>{try{const value=JSON.parse(row?.provenance_json||'null')?.titleSource;return plain(value)&&typeof value.source==='string'?value.source:null;}catch{return null;}};
const rank=source=>{const index=TITLE_SOURCE_ORDER.indexOf(source);return index<0?-1:TITLE_SOURCE_ORDER.length-index;};
const strong=row=>!!row&&(row.status==='reviewed'||row.authority==='owner');
// ADR 0220 (narrowing ADR 0218 decision 5, option C1-1): the identity row this writer creates on a ranked title write is a `titleSource` CARRIER, not an identity verdict. Its
// status is the neutral AIR-42 value `unresolved`: the row asserts nothing about the Film's identity and is never read as an identity fact (only `reviewed` and authority `owner`
// are control inputs of strong(), and the identity verdict stays solely the ADR 0216 read-side resolver). The writer computes, duplicates and persists no verdict.
export const IDENTITY_CARRIER_STATUS='unresolved';
// Build the titleSource object written with a ranked title. TMDB is value-bound only when film.titleProof carries a trusted tmdb anchor matching wanted; otherwise legacy {source,at}.
// Other ranked sources auto-bind field+value to the written title (no TMDB anchor).
function buildTitleSourceCarrier({source,at,wanted,filmIn,trustedTmdb}){
 const out={source,at};
 if(source==='tmdb'){
  const proof=plain(filmIn?.titleProof)?filmIn.titleProof:null;
  if(!proof||proof.field!=='original_title')return out;
  const value=typeof proof.value==='string'?proof.value.trim():'';
  if(!value||value!==wanted)return out;
  if(!plain(proof.anchor)||proof.anchor.scheme!=='tmdb'||proof.anchor.value==null||String(proof.anchor.value)==='')return out;
  if(!Array.isArray(trustedTmdb)||!trustedTmdb.includes(String(proof.anchor.value)))return out;
  return {...out,field:'original_title',value:wanted,anchor:{scheme:'tmdb',value:String(proof.anchor.value)}};
 }
 return {...out,field:'original_title',value:wanted};
}
function shouldWriteSameValueTitle(current,next,wanted,trustedTmdbId){
 if(!next)return false;
 if(sameTitleSourceCarrier(current,{...next,at:current?.at}))return false;
 const curBound=titleSourceValueBound(current,wanted,trustedTmdbId);
 const nextBound=titleSourceValueBound(next,wanted,trustedTmdbId);
 if(curBound&&!nextBound)return false;
 return true;
}

// The guard of a dimension upsert, the one of the removed projector's localization write: a reviewed row is replaced only by an owner write over an owner row, or
// by a reviewed dictionary/owner write over a reviewed one.
function dimensionUpsert(){
 return `INSERT INTO film_dimension (film_id,${DIM_COLUMNS}) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(film_id,dimension) DO UPDATE SET status=excluded.status,source=excluded.source,source_version=excluded.source_version,provenance_json=excluded.provenance_json,value=excluded.value,authority=excluded.authority,last_error=excluded.last_error,failure_reason=excluded.failure_reason,retry_at=excluded.retry_at,attempts=excluded.attempts,next_action=excluded.next_action,updated_at=excluded.updated_at WHERE film_dimension.status<>'reviewed' OR (film_dimension.authority='owner' AND excluded.status='reviewed' AND excluded.authority='owner') OR (COALESCE(film_dimension.authority,'')<>'owner' AND excluded.status='reviewed' AND (excluded.authority IN ('dictionary','owner') OR excluded.source='dictionary'))`;
}
// The same parameters as the removed projector's dimensionParams, so the same state gives the same row.
function dimensionParams(id,state){
 if(!plain(state)||!state.status||!state.updatedAt||!state.dimension)throw failed('film_person_invalid');
 return [id,state.dimension,state.status,state.source??null,state.sourceVersion??null,json(state.provenance),state.value??null,state.provenance?.authority??null,state.lastError??null,state.failureReason??null,state.retryAt??null,state.attempts??0,state.nextAction??'none',state.updatedAt];
}
// The dimension row a dimensionParams list writes, as the index unit reads it (AIR-808 S3.2b): params are [id, dimension, status, source, source_version, provenance_json, value, authority, ..., updated_at].
const dimensionRowOf=params=>({status:params[2],source:params[3],sourceVersion:params[4],provenanceJson:params[5],value:params[6],authority:params[7],updatedAt:params[params.length-1]});
const sameDimension=(stored,params)=>!!stored&&DIM_COLUMNS.split(',').filter(name=>name!=='updated_at').every((name,index)=>(stored[name]??null)===(params[DIM_COLUMNS.split(',').indexOf(name)+1]??null));

const META_FIELDS=[['year','year'],['runtime','runtime'],['synopsis','synopsis'],['poster','poster'],['url','url'],['peopleVersion','people_version'],['r2Key','r2_key'],['contentSha256','content_sha256']];
// A merge, never a blank: a field the caller leaves null, undefined or empty keeps the stored value; genres and payload are replaced only by a non-empty value.
export function mergeMetadata(stored,incoming){
 const base=stored?{schemaVersion:stored.schema_version,year:stored.year,runtime:stored.runtime,synopsis:stored.synopsis,poster:stored.poster,url:stored.url,genres:parse(stored.genres_json)||[],peopleVersion:stored.people_version,payload:parse(stored.payload_json)||{},r2Key:stored.r2_key,contentSha256:stored.content_sha256}:{};
 const out={...base,schemaVersion:Number.isInteger(incoming.schemaVersion)?incoming.schemaVersion:(base.schemaVersion??1),updatedAt:incoming.updatedAt};
 for(const [name] of META_FIELDS)out[name]=blank(incoming[name])?(base[name]??null):incoming[name];
 out.genres=blank(incoming.genres)?(base.genres||[]):incoming.genres;
 out.payload=blank(incoming.payload)?(base.payload||{}):incoming.payload;
 return out;
}
// Same column order and defaults as the removed projector's metadataParams.
function metadataParams(id,m){return [id,m.schemaVersion??1,m.year??null,m.runtime??null,m.synopsis??null,m.poster??null,m.url??null,JSON.stringify(m.genres||[]),m.peopleVersion??null,JSON.stringify(m.payload??{}),m.r2Key??null,m.contentSha256??null,m.updatedAt];}
const METADATA_UPSERT='INSERT INTO film_metadata (film_id,schema_version,year,runtime,synopsis,poster,url,genres_json,people_version,payload_json,r2_key,content_sha256,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(film_id) DO UPDATE SET schema_version=excluded.schema_version,year=excluded.year,runtime=excluded.runtime,synopsis=excluded.synopsis,poster=excluded.poster,url=excluded.url,genres_json=excluded.genres_json,people_version=excluded.people_version,payload_json=excluded.payload_json,r2_key=excluded.r2_key,content_sha256=excluded.content_sha256,updated_at=excluded.updated_at';
const SYNC_UPSERT='INSERT INTO film_sync_state (film_id,metadata_at,synopsis_fetched_at,people_names_version,people_localized_at) VALUES (?,?,?,?,?) ON CONFLICT(film_id) DO UPDATE SET metadata_at=excluded.metadata_at,synopsis_fetched_at=excluded.synopsis_fetched_at,people_names_version=excluded.people_names_version,people_localized_at=excluded.people_localized_at';
const SOURCE_UPSERT='INSERT INTO film_localization_source (film_id,source,value,source_version,provenance_json,request_id,observed_at,updated_at) VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(film_id,source) DO UPDATE SET value=excluded.value,source_version=excluded.source_version,provenance_json=excluded.provenance_json,request_id=excluded.request_id,observed_at=excluded.observed_at,updated_at=excluded.updated_at WHERE excluded.observed_at>film_localization_source.observed_at';
// ADR 0218 decision 3 (D1): the localization-row pieces the projection writer (src/film-localization-projection.js) reuses, so the effective row, its guard and the
// source upsert are ONE implementation: the same resolver inputs, the same strong() guard and SQL WHERE, the same row equality.
export const LOCALIZATION_ROW=Object.freeze({effective:(snapshot,written,policy)=>effectiveLocalization(snapshot,written,policy),params:(id,state)=>dimensionParams(id,state),row:params=>dimensionRowOf(params),upsert:()=>dimensionUpsert(),same:(stored,params)=>sameDimension(stored,params),strong:row=>strong(row),sourceUpsert:SOURCE_UPSERT,legacySourceInsert:SOURCE_UPSERT.replace(/ ON CONFLICT.*$/,' ON CONFLICT(film_id,source) DO NOTHING'),sourceCap:FILM_FACTS_SOURCE_CAP});


// Reads the stored rows of ONE Film (read-only, no gate). The planner is pure over this snapshot.
export async function readFilmSnapshot(env,id){
 const db=database(env);
 if(!db)throw failed('film_person_unavailable');
 const filmId=fenced.filmId(id);
 try{
  const [film,redirect,revision,dimensions,metadata,sync,member,tmdb,sources,provenance]=await Promise.all([
   one(db,'SELECT id,contract_version,canonical_identity,original_title,updated_at FROM film WHERE id=?',[filmId]),
   one(db,'SELECT to_film_id FROM film_redirect WHERE from_id=?',[filmId]),
   one(db,'SELECT revision FROM canonical_revision WHERE kind=? AND id=?',['film',filmId]),
   many(db,`SELECT ${DIM_COLUMNS} FROM film_dimension WHERE film_id=? AND dimension IN ('identity','metadata','localization')`,[filmId]),
   one(db,'SELECT schema_version,year,runtime,synopsis,poster,url,genres_json,people_version,payload_json,r2_key,content_sha256,updated_at FROM film_metadata WHERE film_id=?',[filmId]),
   one(db,'SELECT metadata_at,synopsis_fetched_at,people_names_version,people_localized_at FROM film_sync_state WHERE film_id=?',[filmId]),
   one(db,'SELECT 1 AS present FROM watchlist_film WHERE film_id=?',[filmId]),
   many(db,"SELECT value FROM film_external_id WHERE film_id=? AND scheme='tmdb' AND trusted=1 AND conflicting=0",[filmId]),
   many(db,"SELECT source,value,source_version,provenance_json,request_id,observed_at FROM film_localization_source WHERE film_id=?",[filmId]).catch(error=>{if(/no such table/i.test(String(error?.message||error)))return [];throw error;}),
   // ADR 0214 (AIR-631): null while migration 0049 is absent (today's behaviour); a present control row at `off` reads only the mode; an unreadable control or field table fails the write closed.
   readProvenance(db,filmId),
  ]);
  return {provenance,id:filmId,film,redirect:redirect?redirect.to_film_id:null,revision:Number(revision?.revision??0),dimensions:Object.fromEntries(dimensions.map(row=>[row.dimension,row])),metadata,sync,member:!!member,trustedTmdb:tmdb.map(row=>String(row.value)),sources};
 }catch(error){if(error?.code)throw error;throw failed('film_person_unavailable',error);}
}

// Read only. The NARROW snapshot of the localization reconcile (AIR-877 S4): exactly the stored rows `planLocalizationReconcile` and `projectionInputs` consume — the Film row (existence and
// original title), its redirect, its revision, its localization dimension row and its localization source rows — in ONE batch round trip. The reconcile never reads the identity or metadata
// dimension, the metadata or sync rows, watchlist membership, the trusted TMDB ids or the metadata provenance (tests pin that the plan, the inputs and the intent digest equal the full snapshot's).
// A Film or redirect answer ends the read exactly like the full snapshot. The optional source table keeps its pre-migration tolerance by falling back to single reads when the batch fails.
const LOCALIZATION_SNAPSHOT_READS=[
 ['SELECT id,contract_version,canonical_identity,original_title,updated_at FROM film WHERE id=?','one'],
 ['SELECT to_film_id FROM film_redirect WHERE from_id=?','one'],
 ['SELECT revision FROM canonical_revision WHERE kind=? AND id=?','one'],
 [`SELECT ${DIM_COLUMNS} FROM film_dimension WHERE film_id=? AND dimension='localization'`,'many'],
 ['SELECT source,value,source_version,provenance_json,request_id,observed_at FROM film_localization_source WHERE film_id=?','many'],
];
export async function readLocalizationSnapshot(env,id){
 const db=database(env);
 if(!db)throw failed('film_person_unavailable');
 const filmId=fenced.filmId(id);
 const params=[[filmId],[filmId],['film',filmId],[filmId],[filmId]];
 const specs=LOCALIZATION_SNAPSHOT_READS.map(([sql,kind],index)=>[sql,params[index],kind]);
 try{
  let answers,sourcesMissing=false;
  try{answers=await readBatch(db,specs);}
  catch(error){
   if(!/no such table/i.test(String(error?.message||error)))throw error;
   // The legacy (pre-0049 source table) tolerance: a missing source table reads as no source rows, FLAGGED so that a maintained index path (both 0060 tables present) refuses instead of planning from
   // incomplete inputs (the shared planner always read the source rows there and refused when the table was missing).
   answers=await Promise.all(specs.map(([sql,p,kind],index)=>(kind==='one'?one(db,sql,p):many(db,sql,p)).catch(failure=>{if(index===4&&/no such table/i.test(String(failure?.message||failure))){sourcesMissing=true;return [];}throw failure;})));
  }
  const [film,redirect,revision,dimensions,sources]=answers;
  return {narrow:true,sourcesMissing,id:filmId,film,redirect:redirect?redirect.to_film_id:null,revision:Number(revision?.revision??0),dimensions:Object.fromEntries(dimensions.map(row=>[row.dimension,row])),sources};
 }catch(error){if(error?.code)throw error;throw failed('film_person_unavailable',error);}
}

// The effective localization from the stored rows plus the sources of this write. owner/reviewed come from the dimension row, automatic from the source rows
// (a provisional legacy row of a source with no source row counts as that source's candidate, as loadLocalizationInputs does).
function effectiveLocalization(snapshot,written,policy){
 const row=snapshot.dimensions.localization,input={owner:null,reviewed:null,automatic:[]};
 const bySource=new Map(snapshot.sources.map(item=>[item.source,{source:item.source,value:item.value,sourceVersion:item.source_version,provenance:parse(item.provenance_json),observedAt:item.observed_at}]));
 for(const item of written)bySource.set(item.source,{source:item.source,value:item.value,sourceVersion:item.sourceVersion,provenance:item.provenance,observedAt:item.observedAt});
 input.automatic=[...bySource.values()];
 if(row?.status==='reviewed'&&row.value){if(row.authority==='owner')input.owner={value:row.value,at:row.updated_at};else input.reviewed={value:row.value,source:row.source||'dictionary',at:row.updated_at};}
 else if(row?.status==='provisional'&&row.value&&row.source&&!RESERVED.has(row.source)&&!bySource.has(row.source))input.automatic.push({source:row.source,value:row.value,sourceVersion:row.source_version,provenance:parse(row.provenance_json),observedAt:row.updated_at});
 return resolveFilmTitle(input,policy);
}

function normaliseSources(list,requestId,stored){
 if(!Array.isArray(list)||!list.length||list.length>FILM_FACTS_SOURCE_CAP)throw failed('film_person_invalid');
 const seen=new Set(),known=new Map(stored.map(row=>[row.source,row])),write=[],skipped=[];
 for(const item of list){
  if(!plain(item)||typeof item.source!=='string'||!SOURCE.test(item.source)||RESERVED.has(item.source)||seen.has(item.source)||typeof item.value!=='string'||!item.value.trim()||typeof item.sourceVersion!=='string'||!item.sourceVersion.trim())throw failed('film_person_invalid');
  const provenance=item.provenance??null;
  if(provenance!==null&&(!plain(provenance)||RESERVED.has(provenance.authority)||provenance.status==='reviewed'))throw failed('film_person_invalid');
  const observedAt=instant(item.observedAt);
  if(!observedAt)throw failed('film_person_invalid');
  seen.add(item.source);
  const value=item.value.trim(),row=known.get(item.source);
  if(row&&row.request_id===requestId&&row.value===value&&row.source_version===item.sourceVersion&&row.observed_at===observedAt){skipped.push({field:'source:'+item.source,reason:'replay'});continue;}
  if(row&&!(observedAt>row.observed_at)){skipped.push({field:'source:'+item.source,reason:'stale'});continue;}
  write.push({source:item.source,value,sourceVersion:item.sourceVersion,provenance,observedAt});
 }
 return {write,skipped};
}

// PURE. snapshot: readFilmSnapshot's result. input: {id, at, requestId, updatedAt?, film:{contractVersion, canonicalIdentity?, originalTitle?, source?, authority?},
// evidence?:{verified?}, dimensions?:{identity?, metadata?} (domain dimension states), localization?:{state} | {sources:[...]}, metadata?: object|null,
// sync?: {metadataAt?, synopsisFetchedAt?, peopleNamesVersion?, peopleLocalizedAt?}|null, watchlist?: boolean}
// Returns {statements, changes, skipped, noop}. `noop` is true when every row the call would write is already stored (updated_at aside).
export function planFilmFacts(snapshot,input){
 const id=fenced.filmId(input?.id),at=fenced.text(input.at);fenced.text(input.requestId);
 const filmIn=plain(input.film)?input.film:{};
 if(!Number.isInteger(filmIn.contractVersion))throw failed('film_person_invalid');
 if(input.localization!==undefined&&(!plain(input.localization)||(input.localization.state!==undefined&&input.localization.sources!==undefined)))throw failed('film_person_invalid');
 if(snapshot.redirect)throw failed('film_person_redirect');
 // `requireExisting` (AIR-374 P3a, ADR 0127) is an opt-in precondition of the WRITER (see writeFilmFacts); here it is only validated, so every entry point refuses a non-true value the same way.
 if(input.requireExisting!==undefined&&input.requireExisting!==true)throw failed('film_person_invalid');
 if(input.reviewRoute!==undefined&&input.reviewRoute!==true)throw failed('film_person_invalid');
 const updatedAt=input.updatedAt??at;
 const statements=[],changes=[],skipped=[];
 const stored=snapshot.film;
 // (a) identity overwrite rules
 const identityDim=snapshot.dimensions.identity;
 // `owner` ranks only with authority owner; a bare source name of owner is untrusted.
 const source=typeof filmIn.source==='string'&&(filmIn.source!=='owner'||filmIn.authority==='owner')?filmIn.source:null;
 const incomingOwner=filmIn.authority==='owner'&&source==='owner';
 let canonicalIdentity=stored?.canonical_identity??null,originalTitle=stored?.original_title??null,titleWritten=false;
 if(!blank(filmIn.canonicalIdentity)){
  const wanted=String(filmIn.canonicalIdentity).trim();
  if(!TMDB_IDENTITY.test(wanted)||!snapshot.trustedTmdb.includes(wanted.slice(5)))skipped.push({field:'canonicalIdentity',reason:'needs_trusted_tmdb_id'});
  else if(canonicalIdentity===wanted){/* unchanged */}
  else if(canonicalIdentity===null)canonicalIdentity=wanted;
  else if(strong(identityDim)&&!incomingOwner)skipped.push({field:'canonicalIdentity',reason:identityDim.authority==='owner'?'owner_kept':'reviewed_kept'});
  else if(input.evidence?.verified!==true)throw failed('film_person_identity_conflict');
  else canonicalIdentity=wanted;
 }else if(filmIn.canonicalIdentity!==undefined)skipped.push({field:'canonicalIdentity',reason:'blank'});
 let titleCarrier=null;
 if(!blank(filmIn.originalTitle)){
  const wanted=String(filmIn.originalTitle).trim();
  const currentCarrier=readTitleSource(identityDim);
  const currentSource=currentCarrier?.source||titleSourceOf(identityDim);
  const nextCarrier=rank(source)>=0?buildTitleSourceCarrier({source,at,wanted,filmIn,trustedTmdb:snapshot.trustedTmdb||[]}):null;
  const trustedFor=(carrier)=>carrier?.source==='tmdb'&&plain(carrier.anchor)?String(carrier.anchor.value):(snapshot.trustedTmdb||[])[0]??null;
  // Named title refusals (protected / untrusted / lower rank) share one classifier so same-value and replace paths cannot silently diverge.
  // Strong reviewed/owner identity refuses ANY automatic same-value or replace write (including higher-rank adoption / same-rank attestation); blank fill stays separate below.
  const titleSkipReason=()=>{
   if(strong(identityDim)&&!incomingOwner)return identityDim.authority==='owner'?'owner_kept':'reviewed_kept';
   if(rank(source)<0)return 'untrusted_source';
   if(rank(source)<rank(currentSource))return 'lower_precedence';
   return null;
  };
  if(originalTitle===null||originalTitle===''){originalTitle=wanted;titleWritten=rank(source)>=0;if(titleWritten)titleCarrier=nextCarrier;}
  else if(originalTitle===wanted){
   const protectedSkip=titleSkipReason();
   if(protectedSkip==='owner_kept'||protectedSkip==='reviewed_kept')skipped.push({field:'originalTitle',reason:protectedSkip});
   else if(rank(source)>rank(currentSource)){titleWritten=true;titleCarrier=nextCarrier;}
   else if(rank(source)===rank(currentSource)&&rank(source)>=0&&shouldWriteSameValueTitle(currentCarrier,nextCarrier,wanted,trustedFor(nextCarrier))){titleWritten=true;titleCarrier=nextCarrier;}
   else if(protectedSkip)skipped.push({field:'originalTitle',reason:protectedSkip});
  }
  else{const reason=titleSkipReason();if(reason)skipped.push({field:'originalTitle',reason});else{originalTitle=wanted;titleWritten=true;titleCarrier=nextCarrier;}}
 }else if(filmIn.originalTitle!==undefined)skipped.push({field:'originalTitle',reason:'blank'});
 const filmChanged=!stored||stored.contract_version!==filmIn.contractVersion||(stored.canonical_identity??null)!==canonicalIdentity||(stored.original_title??null)!==originalTitle;
 statements.push(['INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES (?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET contract_version=excluded.contract_version,canonical_identity=excluded.canonical_identity,original_title=excluded.original_title,updated_at=excluded.updated_at',[id,filmIn.contractVersion,canonicalIdentity,originalTitle,updatedAt]]);
 if(filmChanged)changes.push('film');
 if(canonicalIdentity!==null&&canonicalIdentity!==(stored?.canonical_identity??null))statements.push([fenced.assertSql("EXISTS (SELECT 1 FROM film_external_id WHERE film_id=? AND scheme='tmdb' AND value=? AND trusted=1 AND conflicting=0)"),[id,canonicalIdentity.slice(5)]]);
 // (e) lifecycle rows: identity and metadata
 for(const name of ['identity','metadata']){
  const state=input.dimensions?.[name];
  if(state===undefined)continue;
  if(state.dimension!==name)throw failed('film_person_invalid');
  const row=snapshot.dimensions[name];
  // Existing provenance keys survive a write; the titleSource key is changed only together with the title it ranks (below).
  let given=state;
  if(name==='identity'){const {titleSource:_ignored,...rest}=plain(state.provenance)?state.provenance:{};const kept=plain(parse(row?.provenance_json))?parse(row.provenance_json):{};given={...state,provenance:{...kept,...rest}};if(!Object.keys(given.provenance).length)given={...state,provenance:state.provenance??null};}
  const params=dimensionParams(id,given);
  // B1: a locked metadata row is created, changed or cleared only by a review route (ADR 0214 decision 9, ADR 0218 decision 6). Producers never pass one (ADR 0211 decision 1).
  if(name==='metadata'&&input.reviewRoute!==true&&(metadataLocked(row)||params[2]==='reviewed'||params[7]==='owner')){
   if(!(metadataLocked(row)&&sameDimension(row,params)))skipped.push({field:'dimension:metadata',reason:metadataLocked(row)?'metadata_locked':'metadata_lock_review_route'});
   continue;
  }
  if(strong(row)&&!(row.authority==='owner'?(params[2]==='reviewed'&&params[7]==='owner'):(params[2]==='reviewed'&&(params[7]==='dictionary'||params[7]==='owner'||params[3]==='dictionary')))){skipped.push({field:'dimension:'+name,reason:row.authority==='owner'?'owner_kept':'reviewed_kept'});continue;}
  if(!sameDimension(row,params))changes.push('dimension:'+name);
  statements.push([dimensionUpsert(),params]);
 }
 // The provenance of the title: titleSource inside identity.provenance_json, written only with the title it ranks, other keys untouched. The whole carrier object is replaced (no merge of obsolete value/anchor).
 if(titleWritten&&titleCarrier){
  const wroteIdentity=statements.some(item=>item[1]?.[1]==='identity'&&String(item[0]).startsWith('INSERT INTO film_dimension'));
  // ADR 0218 decision 5 (C1): where no identity row exists, a minimal one is created in the same batch, under the same revision CAS, so the rank is never dropped
  // (formerly `no_identity_row`). Its status is the neutral carrier status `unresolved` (ADR 0220: no verdict is computed or stored); provenance_json carries only titleSource. DO NOTHING keeps a row another batch created.
  if(!snapshot.dimensions.identity&&!wroteIdentity){
   changes.push('dimension:identity');
   statements.push([`INSERT INTO film_dimension (film_id,${DIM_COLUMNS}) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(film_id,dimension) DO NOTHING`,[id,'identity',IDENTITY_CARRIER_STATUS,null,null,'{}',null,null,null,null,null,0,'none',updatedAt]]);
  }
  const prior=readTitleSource(identityDim);
  if(!sameTitleSourceCarrier(prior,{...titleCarrier,at:prior?.at}))changes.push('titleSource');
  statements.push(["UPDATE film_dimension SET provenance_json=json_set(COALESCE(provenance_json,'{}'),'$.titleSource',json(?)) WHERE film_id=? AND dimension='identity'",[JSON.stringify(titleCarrier),id]]);
 }
 // (e) effective localization, in the same batch as the source write
 let localizationAfter=null;
 if(input.localization?.state!==undefined){
  const state=input.localization.state;
  if(!plain(state)||state.dimension!=='localization')throw failed('film_person_invalid');
  const params=dimensionParams(id,state),row=snapshot.dimensions.localization;
  if(blank(state.value)&&state.status!=='reviewed'&&row&&!blank(row.value))skipped.push({field:'localization',reason:'blank'});
  else if(strong(row)&&!(row.authority==='owner'?(params[2]==='reviewed'&&params[7]==='owner'):(params[2]==='reviewed'&&(params[7]==='dictionary'||params[7]==='owner'||params[3]==='dictionary'))))skipped.push({field:'localization',reason:row.authority==='owner'?'owner_kept':'reviewed_kept'});
  else{if(!sameDimension(row,params))changes.push('dimension:localization');statements.push([dimensionUpsert(),params]);localizationAfter={dimension:dimensionRowOf(params)};}
 }else if(input.localization?.sources!==undefined){
  const {write,skipped:notWritten}=normaliseSources(input.localization.sources,input.requestId,snapshot.sources);
  skipped.push(...notWritten);
  localizationAfter={sources:write};
  for(const item of write){statements.push([SOURCE_UPSERT,[id,item.source,item.value,item.sourceVersion,JSON.stringify(item.provenance??null),input.requestId,item.observedAt,at]]);changes.push('source:'+item.source);}
  const effective=effectiveLocalization(snapshot,write);
  if(effective.tier==='automatic'){
   const state={dimension:'localization',status:'provisional',source:effective.source,sourceVersion:effective.sourceVersion??null,provenance:effective.provenance??null,value:effective.value,updatedAt:effective.at||at,attempts:0,nextAction:'none'};
   const params=dimensionParams(id,state),row=snapshot.dimensions.localization;
   if(!sameDimension(row,params)){changes.push('dimension:localization');statements.push([dimensionUpsert(),params]);}
   localizationAfter={sources:write,dimension:dimensionRowOf(params)};
  }else if(effective.tier!=='none')skipped.push({field:'localization',reason:effective.tier==='owner'?'owner_kept':'reviewed_kept'});
 }
 // (b) film_metadata
 // ADR 0214 (AIR-631): with the provenance control row at enforce or hold, the six fields go through the one comparator and every metadata batch carries its fences; schema absent or `off` keeps today's merge byte for byte.
 const prov=snapshot.provenance,active=!!prov&&prov.mode!=='off';
 const guards=[];let counts=null,ownerBatch=false,ownerChanged=false;
 if(input.metadata!==undefined&&input.metadata!==null&&!active&&(input.metadata.ownerActions!==undefined||input.metadataAuthority!==undefined))throw failed('film_person_precondition');
 if(input.metadata===null&&!active&&input.metadataAuthority!==undefined)throw failed('film_person_precondition');
 if(input.metadata===null){
  if(active){
   const clear=planMetadataClear(snapshot,input,at);
   if(snapshot.metadata)changes.push('metadata:clear');
   statements.push(...clear.pre);
   statements.push(['DELETE FROM film_metadata WHERE film_id=?',[id]]);
   statements.push(...clear.post);
   counts=clear.counts;ownerBatch=clear.owner;
  }else{
   if(snapshot.metadata)changes.push('metadata:clear');
   statements.push(['DELETE FROM film_metadata WHERE film_id=?',[id]]);
  }
 }else if(input.metadata!==undefined){
  if(!plain(input.metadata)||typeof input.metadata.updatedAt!=='string'||!input.metadata.updatedAt)throw failed('film_person_invalid');
  const decided=active?planMetadataProvenance(snapshot,input,at):null;
  if(decided&&decided.rejected.length){const refusal=failed('film_metadata_rejected');refusal.rejected=decided.rejected;throw refusal;}
  const merged=mergeMetadata(snapshot.metadata,decided?decided.effective:input.metadata),params=metadataParams(id,merged),row=snapshot.metadata;
  const same=!!row&&['schema_version','year','runtime','synopsis','poster','url','genres_json','people_version','payload_json','r2_key','content_sha256'].every((name,index)=>(row[name]??null)===(params[index+1]??null));
  if(!same&&!(decided&&decided.lockedEmpty))changes.push('metadata');
  if(decided){statements.push(...decided.pre);}
  if(!(decided&&decided.lockedEmpty))statements.push([METADATA_UPSERT,params]);
  if(decided){
   statements.push(...decided.post);changes.push(...decided.changes);skipped.push(...decided.skipped);guards.push(...decided.guards);counts=decided.counts;ownerBatch=decided.owner;ownerChanged=decided.changes.length>0;
  }
 }
 // The control fence of EVERY metadata batch (a fill included): the mode and revision the plan read, so a batch planned under one mode never commits under another.
 const control=prov&&input.metadata!==undefined?{mode:prov.mode,revision:prov.revision}:null;
 // The owner command record: one immutable row per committed owner command, a no-op included (it bumps the Film revision), in the same batch as the effect.
 let commandRow=false;
 if(input.ownerCommand!==undefined){
  const command=input.ownerCommand;
  if(!active||!ownerBatch||!plain(command)||typeof command.requestId!=='string'||!command.requestId||!['set','lock','release','revert','refresh'].includes(command.action)||typeof command.digest!=='string'||!/^[0-9a-f]{64}$/.test(command.digest))throw failed('film_person_invalid');
  const atIso=new Date(at).toISOString();
  statements.push(['INSERT INTO film_metadata_owner_command (request_id,film_id,action,command_digest,outcome,applied_revision,at) VALUES (?,?,?,?,?,?,?)',[command.requestId,id,command.action,command.digest,ownerChanged?'applied':'noop',(Number.isInteger(input.expectedRevision)?input.expectedRevision:snapshot.revision)+1,atIso]]);
  commandRow=true;
 }
 // (c) film_sync_state
 if(input.sync===null){
  if(snapshot.sync)changes.push('sync:release');
  statements.push(['DELETE FROM film_sync_state WHERE film_id=?',[id]]);
 }else if(input.sync!==undefined){
  if(!plain(input.sync))throw failed('film_person_invalid');
  const held=snapshot.sync||{};
  const pick=(next,old)=>blank(next)?(old??null):next;
  // Missing or null leaves the stored clock; clearing one is the explicit `clear` list (or sync:null to release the row).
  const clear=input.sync.clear===undefined?[]:input.sync.clear;
  const NAMES={metadataAt:0,synopsisFetchedAt:1,peopleNamesVersion:2,peopleLocalizedAt:3};
  if(!Array.isArray(clear)||clear.some(name=>!(name in NAMES)||!blank(input.sync[name])))throw failed('film_person_invalid');
  const final=[pick(input.sync.metadataAt,held.metadata_at),pick(input.sync.synopsisFetchedAt,held.synopsis_fetched_at),Number.isInteger(input.sync.peopleNamesVersion)?input.sync.peopleNamesVersion:(held.people_names_version??null),pick(input.sync.peopleLocalizedAt,held.people_localized_at)];
  for(const name of clear)final[NAMES[name]]=null;
  const same=!!snapshot.sync&&final[0]===(held.metadata_at??null)&&final[1]===(held.synopsis_fetched_at??null)&&final[2]===(held.people_names_version??null)&&final[3]===(held.people_localized_at??null);
  if(!same)changes.push('sync');
  statements.push([SYNC_UPSERT,[id,...final]]);
 }
 // (d) watchlist membership
 if(input.watchlist===true){
  if(!snapshot.member)changes.push('membership:set');
  statements.push(['INSERT INTO watchlist_film (film_id,updated_at) VALUES (?,?) ON CONFLICT(film_id) DO UPDATE SET updated_at=excluded.updated_at',[id,updatedAt]]);
 }else if(input.watchlist===false){
  if(snapshot.member)changes.push('membership:clear');
  statements.push(['DELETE FROM watchlist_film WHERE film_id=?',[id]]);
 }else if(input.watchlist!==undefined)throw failed('film_person_invalid');
 if(statements.length+guards.length+(control?1:0)+4>MUTATION_STATEMENT_CAP)throw failed('film_person_bounded');
 return {id,statements,changes,skipped,guards,control,counts,noop:changes.length===0&&!commandRow,index:{originalTitle,localization:localizationAfter}};
}

// The fenced write of the film-side producer facts of ONE Film. Refuses before the database unless the marker is open. A call whose rows are all
// stored already (a replay, or a settled unknown outcome) opens no batch. input: see planFilmFacts, plus expectedRevision.
// ADR 0244 Part T node D3: `input.measureScope` {origin, operation, leaseId?} selects the measured variant BY ORIGIN AND OPERATION (never by the
// presence of a receipt tail): the final plan's counts ride in the applied tail, the revision bump is the witness bump, and every classification
// (measured zero included) carries the live mode/revision fence. Callers of the scoped operations pass it; everybody else keeps the legacy batch.
export async function writeFilmFacts(env,input){
 const id=fenced.filmId(input?.id),expected=fenced.revisionOf(input.expectedRevision),at=fenced.text(input.at);
 fenced.text(input.requestId);
 if(input.receiptMark!==undefined&&input.receiptMark!==null){
  const mark=input.receiptMark;
  const ok=typeof mark==='object'&&typeof mark.requestId==='string'&&mark.requestId&&Number.isInteger(mark.attempt)&&mark.attempt>=1&&typeof mark.now==='string'&&mark.now&&mark.target&&mark.target.kind==='film'&&mark.target.id===id;
  if(!ok)throw failed('film_person_invalid');
 }
 const gate=fenced.bindProducerFence(env,assertWritable(await readWriterGate(env)));
 // ADR 0203 (AIR-582): once the membership marker says `sync`, the Letterboxd Sync `membership` effect is the ONLY writer of `watchlist_film`. A facts input that still carries `watchlist` (set, clear or release) is refused
 // here, at the writer every Producer path goes through, so a stale plan or a receipt replay can never become a second writer. The marker is also re-asserted INSIDE the batch below while it is `producer`.
 const membership=input.watchlist!==undefined?await membershipMarker(env):{present:false};
 if(membership.present&&membership.mode==='sync')throw failed('film_person_membership_owned');
 const snapshot=await readFilmSnapshot(env,id);
 const plan=planFilmFacts(snapshot,input);
 // ADR 0217 decision 8d (AIR-671): a write that would CREATE `film:tmdb:<n>` asserts, INSIDE the fenced batch below, that no row of the movie id exists (any trust, any Film), so a plan made before an attach (or a Discovery admission)
 // fails the whole batch closed (`film_person_precondition`) and never mints a duplicate. The only row of the movie id a creating write tolerates is the target's own trusted, non-conflicting one (a concurrent admission of the same movie);
 // a Film created by another batch in the meantime does not lift the requirement (the revision CAS refuses it as well). The writer takes an EXPLICIT Film target and never resolves a movie reference: that is done at the source boundary
 // (`resolveSourceIdentities`, which also puts the exact owner proof into `guards`, asserted in this same batch).
 const mint=snapshot.film?null:SPELLED_TMDB.exec(id)?.[1]??null;
 // `requireExisting: true` (AIR-374 P3a, ADR 0127): a producer that must NEVER create a Film. Checked here against the read AND again inside the fenced batch below, so a Film deleted after this read fails the whole batch (receipt tail
 // included) with `film_person_precondition`. Without the option nothing changes: the upsert creates the Film, as the EPG Film producer relies on.
 if(input.requireExisting===true&&!snapshot.film)throw failed('film_person_precondition');
 if(plan.noop)return {id,revision:snapshot.revision,written:false,reason:'unchanged',skipped:plan.skipped};
 // ADR 0244 node D3, after the FINAL plan (decision 14: counts come from the plan that built this batch): the measured variant needs the
 // measurement schema and a provenance control to fence against — read already with the snapshot (`measureGate` is non-null only on a 0063
 // schema, readProvenance's own fallback); without either the batch below is the legacy one byte for byte, at zero extra queries.
 const db=database(env);
 const scope=input.measureScope&&isMeasuredScope(input.measureScope.origin,input.measureScope.operation)?input.measureScope:null;
 const measured=!!(scope&&input.receiptMark&&snapshot.provenance&&snapshot.provenance.measureGate!==null&&snapshot.provenance.measureGate!==undefined);
 let runKey=null,gen=null,tail;
 if(measured){
  // Attribution is separate from measurement (decision 20): EPG names the lineage its fence proves; C1 names its lease generation only on a schema
  // that actually has the column. Anything unprovable stays measured and unattributed.
  if(scope.origin==='epg')runKey=epgLineageOf(gate.producerFence);
  else if(scope.origin==='catalog_enrichment'&&typeof scope.leaseId==='string'&&scope.leaseId&&await attemptGenCapability(db))gen={lease:scope.leaseId};
  const prov=snapshot.provenance,mark=input.receiptMark;
  const measurement=prov.mode==='off'?unmeasuredColumns({controlRevision:prov.revision,runKey,gen})
   :measuredColumns({counts:plan.counts??emptyCounts(),mode:prov.mode,controlRevision:prov.revision,reason:plan.counts?null:(input.metadata===undefined?'no_metadata':null),runKey,gen});
  tail=measuredTail({origin:scope.origin,operation:scope.operation,requestId:mark.requestId,attempt:mark.attempt,target:{kind:'film',id},now:mark.now,measurement});
 }else tail=fenced.receiptTail(input.receiptMark,{kind:'film',id});
 const entities=[{kind:'film',id,expected}];
 const statements=fenced.head(gate,entities);
 statements.push([fenced.assertSql('NOT EXISTS (SELECT 1 FROM film_redirect WHERE from_id=?)'),[id]]);
 if(mint!==null)statements.push([fenced.assertSql("NOT EXISTS (SELECT 1 FROM film_external_id WHERE scheme='tmdb' AND value=? AND NOT (film_id=? AND trusted=1 AND conflicting=0))"),[mint,id]]);
 if(input.requireExisting===true)statements.push([fenced.assertSql('EXISTS (SELECT 1 FROM film WHERE id=?)'),[id]]);
 if(membership.present)statements.push([fenced.assertSql("EXISTS (SELECT 1 FROM watchlist_membership_authority WHERE id=1 AND mode='producer')"),[]]);
 // AIR-572: caller-supplied proof conditions (the Producer's Letterboxd claim / owner / redirect proof of this Film target), asserted INSIDE the same
 // fenced batch, so a claim or redirect that changed after the plan fails the whole batch (receipt tail included) and nothing is written. Same shape and
 // bound as mutateFilm: at most 12, internal code only. Not part of the content digest.
 if(input.guards!==undefined){
  if(!Array.isArray(input.guards)||input.guards.length>12||input.guards.some(guard=>!guard||typeof guard.sql!=='string'||!guard.sql||!Array.isArray(guard.params)||guard.params.some(value=>value===undefined)))throw failed('film_person_invalid');
  for(const guard of input.guards)statements.push([fenced.assertSql(guard.sql),guard.params]);
 }
 if(plan.control)statements.push([fenced.assertSql('EXISTS (SELECT 1 FROM film_metadata_provenance_control WHERE id=1 AND mode=? AND revision=?)'),[plan.control.mode,plan.control.revision]]);
 // Decision 15's fence covers EVERY active-mode classification, the measured zero vector of a call without metadata included (plan.control is set only for metadata batches).
 if(measured&&!plan.control)statements.push([fenced.assertSql('EXISTS (SELECT 1 FROM film_metadata_provenance_control WHERE id=1 AND mode=? AND revision=?)'),[snapshot.provenance.mode,snapshot.provenance.revision]]);
 for(const guard of plan.guards)statements.push([fenced.assertSql(guard.sql),guard.params]);
 statements.push(...plan.statements);
 // The mandatory witness bump of the scoped variant (decision 15): one function (`bumpFor`) owns the choice, so no scoped writer can fall back to the plain BUMP unnoticed.
 statements.push(measured?bumpFor({origin:scope.origin,operation:scope.operation,requestId:input.receiptMark.requestId,kind:'film',id,at}):[fenced.BUMP,['film',id,at]]);
 // AIR-808 S3.2b: the derived search index unit, planned over the Film's names AFTER this write and the localization rows this write adds, in the same fenced batch and outside the project
 // statement cap (that cap bounds the writer's own statements). `null` while the maintenance gate is closed or the index tables are absent: the batch is then exactly the old one.
 const index=await planFilmSearchIndexUnit(env,{id,assertSql:fenced.assertSql,pending:{originalTitle:plan.index.originalTitle},localization:plan.index.localization});
 await fenced.commit(env,gate,statements,entities,tail,index?index.statements:[]);
 return {id,revision:expected+1,written:true,changes:plan.changes,skipped:plan.skipped,...(plan.counts?{provenance:plan.counts}:{})};
}

// Read-only. Does D1 already hold every row the call would write? Used by producers.readback to settle an unknown outcome by CONTENT.
export async function filmFactsPresent(db,input){
 try{
  const snapshot=await readFilmSnapshot(db,input.id);
  return !snapshot.redirect&&planFilmFacts(snapshot,input).noop;
 }catch{return false;}
}



// ---- ADR 0203 (AIR-582): the canonical membership projection of the Letterboxd Sync ------------------------------------------
// The marker row of schema 37; an absent table is the legacy state (the Producer owns membership). A storage error other than an absent table fails closed (it throws), never "legacy".
export async function membershipMarker(env){
 const db=database(env);
 if(!db)throw failed('film_person_unavailable');
 try{
  const row=await one(db,'SELECT mode,generation,baseline_version FROM watchlist_membership_authority WHERE id=1');
  if(!row||(row.mode!=='producer'&&row.mode!=='sync'))throw failed('film_person_unavailable');
  return {present:true,mode:row.mode,generation:Number(row.generation),baselineVersion:row.baseline_version==null?null:Number(row.baseline_version)};
 }catch(error){
  if(error?.code)throw error;
  if(/no such table/i.test(String(error?.cause?.message||error?.message||error)))return {present:false};
  throw failed('film_person_unavailable',error);
 }
}

// The fenced write of ONE Film's membership by the Letterboxd Sync (the single writer once the marker is `sync`). It never creates a Film, never touches identity, metadata or credits, and refuses a redirected Film.
// The per-film VERSION FENCE (watchlist_film_fence) lives in the same batch: a write for Watchlist version V is applied only while no newer version was applied for the Film, so a late effect V can never land over V+1
// (add -> remove -> add included); the fence row is kept after a removal as a tombstone. An equal version is an idempotent replay. `guards` are the resolver's proofs (claim / owner / redirect), asserted in the batch too.
// input: {id, member:boolean, version, at, expectedRevision?, guards?, baseline?:true} -> {id, written:boolean, reason?:'stale'|'unchanged', revision}
export async function setFilmMembership(env,input){
 const id=fenced.filmId(input?.id),at=fenced.text(input.at);
 if(typeof input.member!=='boolean'||!Number.isInteger(input.version)||input.version<1)throw failed('film_person_invalid');
 const gate=fenced.bindProducerFence(env,assertWritable(await readWriterGate(env)));
 const marker=await membershipMarker(env);
 // `baseline: true` is the ONE-TIME baseline reconciliation (ADR 0203): it may also run while the marker is still `producer` (before the owner's switch, with the Producer held); every other caller needs `sync`.
 if(!marker.present||(marker.mode!=='sync'&&!(input.baseline===true&&marker.mode==='producer')))throw failed('film_person_membership_closed');
 const db=database(env);
 let film,redirect,revision,fence,member;
 try{
  [film,redirect,revision,fence,member]=await Promise.all([
   one(db,'SELECT id FROM film WHERE id=?',[id]),
   one(db,'SELECT to_film_id FROM film_redirect WHERE from_id=?',[id]),
   one(db,'SELECT revision FROM canonical_revision WHERE kind=? AND id=?',['film',id]),
   one(db,'SELECT version,member FROM watchlist_film_fence WHERE film_id=?',[id]),
   one(db,'SELECT 1 AS present FROM watchlist_film WHERE film_id=?',[id]),
  ]);
 }catch(error){throw failed('film_person_unavailable',error);}
 if(!film)throw failed('film_person_precondition');
 if(redirect)throw failed('film_person_redirect');
 const expected=input.expectedRevision===undefined?Number(revision?.revision??0):fenced.revisionOf(input.expectedRevision);
 if(fence&&Number(fence.version)>input.version)return {id,written:false,reason:'stale',revision:expected};
 // Equal version and the same stored state: nothing to write (a replay, or the reconcile of an already applied version).
 if(fence&&Number(fence.version)===input.version&&Number(fence.member)===(input.member?1:0)&&!!member===input.member)return {id,written:false,reason:'unchanged',revision:expected};
 if(input.guards!==undefined&&(!Array.isArray(input.guards)||input.guards.length>12||input.guards.some(guard=>!guard||typeof guard.sql!=='string'||!guard.sql||!Array.isArray(guard.params)||guard.params.some(value=>value===undefined))))throw failed('film_person_invalid');
 const entities=[{kind:'film',id,expected:expected}];
 const statements=fenced.head(gate,entities);
 statements.push([fenced.assertSql('EXISTS (SELECT 1 FROM film WHERE id=?) AND NOT EXISTS (SELECT 1 FROM film_redirect WHERE from_id=?)'),[id,id]]);
 statements.push([fenced.assertSql("EXISTS (SELECT 1 FROM watchlist_membership_authority WHERE id=1 AND mode=? AND generation=?)"),[marker.mode,marker.generation]]);
 for(const guard of input.guards||[])statements.push([fenced.assertSql(guard.sql),guard.params]);
 // The version fence: refused (the whole batch rolls back) when a NEWER version was applied after the read above.
 statements.push([fenced.assertSql('NOT EXISTS (SELECT 1 FROM watchlist_film_fence WHERE film_id=? AND version>?)'),[id,input.version]]);
 statements.push(['INSERT INTO watchlist_film_fence (film_id,version,member,updated_at) VALUES (?,?,?,?) ON CONFLICT(film_id) DO UPDATE SET version=excluded.version,member=excluded.member,updated_at=excluded.updated_at',[id,input.version,input.member?1:0,at]]);
 statements.push(input.member
  ?['INSERT INTO watchlist_film (film_id,updated_at) VALUES (?,?) ON CONFLICT(film_id) DO UPDATE SET updated_at=excluded.updated_at',[id,at]]
  :['DELETE FROM watchlist_film WHERE film_id=?',[id]]);
 statements.push([fenced.BUMP,['film',id,at]]);
 await fenced.commit(env,gate,statements,entities,undefined);
 return {id,written:true,revision:expected+1,member:input.member};
}
