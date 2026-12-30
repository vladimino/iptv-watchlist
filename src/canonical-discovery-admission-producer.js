// AIR-374 P3c, the `film_mutation` unit of the DISCOVERY ADMISSION producer (ADR 0126 decision 2: the kind `film_mutation` belongs to the Discovery admission; ADR 0119 receipts). A verified movie id (a `tmdb_<n>` key) of a Discovery catalog
// admission becomes a canonical Film that carries the trusted `tmdb` external id (and the title when the Film has none), or lands on the Film that already holds that id. The unit never merges, never removes and never rewrites what is stored.
// The live call site and the `film_mutation` replay admit through the unified TMDB-only commit (src/discovery-unified-admission.js). `applyDiscoveryAdmission` remains the historical `mutateFilm` unit: the chunk, the authority hook and receipt replay do not call it. An open `film_mutation` receipt is abandoned after a terminal unified settlement and is never marked applied. A non-terminal `redirect`, and a missing source, leave that receipt retryable even when the target revision moved. `source_unavailable` stays retryable. A digest mismatch and an identity refusal stay terminal. Nothing in this module changes a canonical table by SQL.
// Route gate: the marker is read ONCE through `writerRoute` (src/canonical-writer-route.js). Unless it is `open` (writer `canonical`) the unit returns `skipped` before any other statement (the projector stays the only canonical writer at `legacy`,
// `r2` and `prepared`); `held` and an unreadable marker throw, a producer defers and never falls back to R2.
// Identity safety (typed refusals BEFORE any receipt, never a silent remap):
//   - the Film is found by the trusted, non-conflicting `tmdb` id (the unique partial index `film_external_id_one_trusted` allows one owner), else it is `film:tmdb:<n>`;
//   - the same `tmdb` value held UNTRUSTED or CONFLICTING by another Film, or trusted by more than one Film, is `identity_collision` (the admission is held for the owner, not merged);
//   - a redirect source is `film_person_redirect`; a Film whose stored trusted `tmdb` is a DIFFERENT value is `identity_collision` (two verified identities are never one Film).
// Stored title and contract version are never overwritten: the title is written only when the stored one is absent or blank. A no-op (the Film already holds the id and a title) writes nothing and has NO receipt (E5).
// Idempotency and replay: the stable request id comes from the source event (the admission generation or run id), the kind, the target and the content digest; the registry spec re-plans from the producer's own source and a digest that moved on
// is a typed terminal abandon (`producer_source_changed`). Stored in the receipt: operation kind, origin, target, digests, revisions, state; no payload, title or personal data.
import {RETRY_POLICY,defineOperation,digestOf,operationRegistry,receiptedWrite} from './canonical-receipts.js';
import {reconcileOwnOrigin} from './canonical-producer-adapters.js';
import {mutateFilm} from './canonical-mutations.js';
import {reconcileDiscoveryMovie,reconcileDiscoveryMovies} from './discovery-unified-admission.js';
import {SOURCE_CHANGED,producerRequestId} from './canonical-producer-adapters.js';
import {database,failed,many,one} from './film-person-authority.js';
import {writerRoute} from './canonical-writer-route.js';
import {applyFilmLocalizationProjection,filmLocalizationProjectionOperation} from './canonical-metadata-sync-producer.js';
import {readProjectionInputs} from './film-localization-projection.js';

export const DISCOVERY_ADMISSION_OPERATION='film_mutation';
export const DISCOVERY_ORIGIN='discovery';
export const DISCOVERY_ADMISSION_REFUSALS=new Set(['film_person_invalid','film_person_redirect','film_person_reference','film_person_bounded','identity_collision']);
// `terminal` is the unified coordinator's flag. `redirect` is non-terminal. `source_unavailable` stays retryable when a caller still labels the missing row terminal.
function admissionRetryable(done){
 return !!done&&(done.terminal!==true||done.reason==='source_unavailable'||done.outcome==='source_unavailable');
}
const TMDB=/^[1-9]\d{0,11}$/;
const plain=value=>!!value&&typeof value==='object'&&!Array.isArray(value);

// content: {tmdbId, title|null}. The write clock `at` is not content. The title is trimmed; blank is none.
export function discoveryAdmissionContent(input){
 if(!plain(input)||!TMDB.test(String(input.tmdbId??'')))throw failed('film_person_invalid');
 const title=typeof input.title==='string'&&input.title.trim()?input.title.trim():null;
 return {tmdbId:String(input.tmdbId),title};
}
export async function discoveryAdmissionDigest(input){
 return digestOf({operation:DISCOVERY_ADMISSION_OPERATION,target:'film:tmdb:'+discoveryAdmissionContent(input).tmdbId,content:discoveryAdmissionContent(input)});
}

const revisionOf=async(db,id)=>Number((await one(db,"SELECT revision FROM canonical_revision WHERE kind='film' AND id=?",[id]))?.revision??0);
// Read-only plan: {id, exists, noop, action:'create'|'update'|'none', revision, contractVersion, add, title}. Throws before any receipt: identity_collision, film_person_redirect.
export async function planAdmissionFilm(env,input){
 const {tmdbId,title}=discoveryAdmissionContent(input);
 const db=database(env);
 const holders=await many(db,"SELECT film_id,trusted,conflicting FROM film_external_id WHERE scheme='tmdb' AND value=?",[tmdbId]);
 const trusted=holders.filter(row=>row.trusted===1&&row.conflicting===0);
 if(trusted.length>1||holders.some(row=>!(row.trusted===1&&row.conflicting===0)&&!trusted.some(other=>other.film_id===row.film_id)))throw failed('identity_collision');
 // ADR 0305: an id its Film left because TMDB removed it belongs to that Film: nothing is added and no Film is minted.
 const moved=holders.length?[]:await many(db,"SELECT film_id FROM film_external_id WHERE scheme='tmdb_dead' AND value=?",[tmdbId]);
 if(moved.length>1)throw failed('identity_collision');
 if(moved.length){
  const owner=moved[0].film_id;
  if(await one(db,'SELECT 1 AS x FROM film_redirect WHERE from_id=?',[owner]))throw failed('film_person_redirect');
  const stored=await one(db,'SELECT contract_version FROM film WHERE id=?',[owner]);
  return {id:owner,exists:true,noop:true,action:'none',revision:await revisionOf(db,owner),contractVersion:stored.contract_version,add:[],title:null,moved:true};
 }
 const id=trusted[0]?.film_id||'film:tmdb:'+tmdbId;
 if(await one(db,'SELECT 1 AS x FROM film_redirect WHERE from_id=?',[id]))throw failed('film_person_redirect');
 const revision=await revisionOf(db,id);
 const row=await one(db,'SELECT contract_version,original_title FROM film WHERE id=?',[id]);
 if(row){
  // A Film that holds a DIFFERENT trusted tmdb value is another identity.
  if(await one(db,"SELECT 1 AS x FROM film_external_id WHERE film_id=? AND scheme='tmdb' AND value<>? AND trusted=1 AND conflicting=0",[id,tmdbId]))throw failed('identity_collision');
 }
 const hasId=trusted.length===1;
 const needsTitle=!!title&&!(typeof row?.original_title==='string'&&row.original_title.trim());
 const noop=!!row&&hasId&&!needsTitle;
 return {id,exists:!!row,noop,action:noop?'none':row?'update':'create',revision,contractVersion:row?row.contract_version:1,add:hasId?[]:[{scheme:'tmdb',value:tmdbId,trusted:true,conflicting:false,provenance:{source:'discovery',verified:true}}],title:needsTitle||!row?title:null};
}

const mark=(ctx,clock)=>({requestId:ctx.requestId,attempt:ctx.attempt,now:clock(),target:ctx.target});
// The fenced write: what is still missing NOW, from a fresh read. Nothing to write means no batch, so no receipt mark (the receipt then ends `unknown`, E5).
async function writeUnit(env,input,requestId,ctx,clock){
 const plan=await planAdmissionFilm(env,input);
 if(plan.noop)return {id:plan.id,revision:plan.revision,already:true};
 return mutateFilm(env,{id:plan.id,expectedRevision:ctx.currentRevision,at:input.at,
  film:{contractVersion:plan.contractVersion,...(plan.title?{originalTitle:plan.title}:{}),externalIds:plan.add},
  ...(plan.add.length?{guards:[{sql:"NOT EXISTS (SELECT 1 FROM film_external_id WHERE scheme='tmdb_dead' AND value=?)",params:[plan.add[0].value]}]}:{}),receiptMark:mark(ctx,clock)});
}

// The registry spec for `reconcileReceipts`. replan(receipt) -> the unit input ({tmdbId,title,at}) of the receipt's target, or null (the caller's re-plan reads the producer's own source: the current `discovery_admission` row).
export function discoveryAdmissionOperation({replan,now=()=>new Date().toISOString()}={}){
 if(typeof replan!=='function')throw failed('film_person_invalid');
 const planned=async receipt=>{
  let input=null;
  try{input=await replan(receipt);}catch{input=null;}
  if(!input)return null;
  let ok=false;
  try{ok=(await discoveryAdmissionDigest(input))===receipt.contentDigest;}catch{ok=false;}
  return {input,ok};
 };
 const planOf=async(env,input)=>{try{return await planAdmissionFilm(env,input);}catch(error){if(DISCOVERY_ADMISSION_REFUSALS.has(error?.code))return null;throw error;}};
 return defineOperation({
  operation:DISCOVERY_ADMISSION_OPERATION,
  atomic:true,
  readback:async(env,target,receipt)=>{
   const found=await planned(receipt);
   if(found&&!found.ok)return {disposition:'abandon',errorClass:SOURCE_CHANGED};
   if(!found)return {digest:null,revision:await revisionOf(database(env),target.id)};
   const plan=await planOf(env,found.input);
   return {digest:plan?.noop?receipt.contentDigest:null,revision:plan?plan.revision:await revisionOf(database(env),target.id)};
  },
  replay:async(env,receipt)=>{
   const found=await planned(receipt);
   if(!found)throw failed('producer_replan_unavailable');
   if(!found.ok)throw failed('film_person_invalid');
   const done=await reconcileDiscoveryMovie(env,found.input.tmdbId,{now});
   if(done.outcome==='admitted'||done.outcome==='attached'||done.outcome==='present')return {released:true,errorClass:'settled_by_film_admission'};
   // A non-terminal outcome keeps the receipt. A terminal refusal releases it. source_unavailable stays retryable.
   if(admissionRetryable(done))throw failed('film_person_precondition');
   const reason=typeof done.reason==='string'&&/^[a-z][a-z0-9_]{0,63}$/.test(done.reason)?done.reason:'admission_refused';
   return {released:true,errorClass:reason};
  },
  revalidate:async(env,receipt)=>{
   const found=await planned(receipt);
   // A digest that no longer matches is a terminal source change. A missing source is not: replay classifies it and the receipt stays due.
   if(found&&!found.ok)return 'stale';
   if(!found)return 'proceed';
   let refusal=null,plan=null;
   try{plan=await planAdmissionFilm(env,found.input);}
   catch(error){
    if(!DISCOVERY_ADMISSION_REFUSALS.has(error?.code))throw error;
    refusal=error.code;
   }
   if(plan?.noop)return 'superseded';
   // An unresolved redirect is non-terminal. Replay must run, including after the target revision moved, so the receipt is not abandoned as a stale revision.
   if(refusal==='film_person_redirect')return 'proceed';
   if(!plan)return 'stale';
   return 'proceed';
  },
 });
}

// ONE admitted Film per source event. opts: {event, input:{tmdbId, title?, at}, replan?, now?, policy?}. Returns:
//   {state:'skipped', reason:'film_person_route_not_open', receipt:false}   the marker is not `open`: one marker read, nothing else;
//   {state:'noop', receipt:false}                                    the Film already holds the id (and a title): no receipt, no batch;
//   {state:'applied'|'unknown'|..., requestId, ...}                  the receiptedWrite outcome.
export async function applyDiscoveryAdmission(env,options={}){
 const route=await writerRoute(env);
 if(route.writer!=='canonical')return {state:'skipped',reason:'film_person_route_not_open',receipt:false};
 return applyRouted(env,options);
}
async function applyRouted(env,{event,input,replan,now,policy=RETRY_POLICY}={}){
 const digest=await discoveryAdmissionDigest(input);
 const plan=await planAdmissionFilm(env,input);
 const target={kind:'film',id:plan.id};
 const requestId=await producerRequestId({origin:DISCOVERY_ORIGIN,operation:DISCOVERY_ADMISSION_OPERATION,event,target,digest});
 if(plan.noop)return {state:'noop',receipt:false,requestId};
 const clock=typeof now==='function'?now:()=>now||new Date().toISOString();
 const hooks=discoveryAdmissionOperation({replan:replan||(async()=>input),now:clock});
 const outcome=await receiptedWrite(env,{requestId,operation:DISCOVERY_ADMISSION_OPERATION,origin:DISCOVERY_ORIGIN,target,expectedRevision:plan.revision,digest,now:clock,policy},{
  atomic:true,
  readback:hooks.readback,
  revalidate:hooks.revalidate,
  run:ctx=>writeUnit(env,input,requestId,ctx,clock),
 });
 return {...outcome,requestId};
}

// ---- the call site (the Discovery admission commit): bounded, never throws, never delays discovery beyond its own deadline ----
export const ADMIT_PER_CALL=10;
export const SWEEP_PER_CALL=5;
const clockOf=now=>typeof now==='function'?now:()=>now||new Date().toISOString();
const titleOf=payload=>{try{const value=JSON.parse(payload)?.title;return typeof value==='string'?value:null;}catch{return null;}};
// The unit input of a Discovery film key and entry: a verified movie only. An admission entry is verified when its canonicalIdentity is `tmdb:<tmdbId>` (the writer validates it); a `tmdb_tv*` key, a TV entry, a key whose id is not the entry's tmdbId or
// an entry without that identity is never admitted.
export function admissionInput(key,entry,at){
 const match=/^tmdb_([1-9]\d{0,11})$/.exec(String(key??''));
 if(!match||!plain(entry)||String(entry.tmdbId??'')!==match[1]||entry.canonicalIdentity!=='tmdb:'+match[1]||entry.mediaType==='tv'||entry.kind==='tv')return null;
 const localized=typeof entry.title==='string'?entry.title:null,titleSource=titleSourceOf(entry,localized);
 // AIR-721: with an explicit Russian proof the entry title IS the localized candidate, never the original: the Film's original title comes only from the entry's own `original` evidence (or stays absent).
 const original=titleSource?.originalTitle??null;
 return {tmdbId:match[1],title:titleSource?original:localized,at,...(titleSource?{titleSource}:{})};
}
// AIR-721. The original title of a proof-bearing entry is the one the verified detail carried inside the proof (`originalTitle`), never the record's presentation `original` (which may be the EPG candidate). The explicit language of the admitted title, as the acquisition recorded it from the TMDB response (src/discovery.js movieTitleSource): a `ru` translation of that very value, never inferred. Anything else is no claim: the title is
// then NOT offered as a localization source (the stored Film keeps what it has). The value must be this entry's own title and Russian text; an old snapshot without the record never gets one invented.
const RUSSIAN_TEXT=/[а-яё]/i;
export function titleSourceOf(entry,title){
 const record=plain(entry)?entry.titleSource:null,value=typeof title==='string'?title.trim():'';
 if(!plain(record)||record.source!=='tmdb'||record.language!=='ru'||record.languageBasis!=='explicit'||!value||record.languageValue!==value||!RUSSIAN_TEXT.test(value))return null;
 if(typeof record.observedAt!=='string'||Number.isNaN(Date.parse(record.observedAt)))return null;
 const originalTitle=typeof record.originalTitle==='string'&&record.originalTitle.trim()?record.originalTitle.trim():null;
 return {source:'tmdb',language:'ru',languageBasis:'explicit',languageValue:value,...(originalTitle?{originalTitle}:{}),observedAt:new Date(record.observedAt).toISOString()};
}
// AIR-721. The localization of one admitted Film is the projection-aware unit (ADR 0218 decision 3, ADR 0243 decision 2): the `discovery` source row, the effective dimension projection and the owner-review token are ONE fenced batch
// under the receipted operation `film_localization_projection` (origin `discovery`). Its evidence is the COMMITTED current admission row (generation, payload), read at the write, never the in-memory entry of the call site.
export const DISCOVERY_LOCALIZATION_SOURCE_VERSION='tmdb_translations_ru/v1';
const LOCALIZATION_EVENT='discovery:localization:';
const tmdbOfTarget=async(db,id)=>/^film:tmdb:([1-9]\d{0,11})$/.exec(id)?.[1]||(await one(db,"SELECT value FROM film_external_id WHERE film_id=? AND scheme='tmdb' AND trusted=1 AND conflicting=0",[id]))?.value||null;
// The unit input of a committed admission row {tmdb_id, payload_json, generation}: null without an explicit proof (nothing is claimed), {absent:true} when the Film is not there. Identity refusals throw (identity_collision, film_person_redirect).
export async function discoveryLocalizationUnit(env,row,at){
 let entry=null;
 try{entry=JSON.parse(row.payload_json);}catch{return null;}
 const admitted=admissionInput('tmdb_'+row.tmdb_id,entry,at);
 const proof=admitted?.titleSource;
 if(!proof)return null;
 const plan=await planAdmissionFilm(env,{tmdbId:row.tmdb_id,title:null});
 // The Film must exist AND already hold the admission's trusted tmdb claim (a non-empty `plan.add` means the claim is not there yet: the film unit has not settled, so nothing is published).
 // ADR 0305: the observation is of a removed record; the fence would refuse it for the moved Film, so nothing is planned.
 if(plan.moved)return null;
 if(!plan.exists||plan.add.length)return {absent:true};
 const source={source:'discovery',value:proof.languageValue,sourceVersion:DISCOVERY_LOCALIZATION_SOURCE_VERSION,provenance:{upstream:proof.source,language:proof.language,languageBasis:proof.languageBasis,languageValue:proof.languageValue},observedAt:proof.observedAt};
 const inputs=await readProjectionInputs(env,plan.id,[source]);
 // The witness binds the COMMITTED observation (generation, value, observation time as stored) into the operation's evidence and into the fence of the write batch itself.
 const witness={kind:'discovery_admission',tmdbId:String(row.tmdb_id),generation:Number(row.generation),value:proof.languageValue,observedAt:entry.titleSource.observedAt,canonicalIdentity:String(row.canonical_identity??''),observationKey:row.observation_key==null?null:String(row.observation_key),title:String(entry.title??'')};
 return {id:plan.id,input:{id:plan.id,at,sources:[source],inputs,witness}};
}
// ONE committed admission row -> its localization. The row is read again here (state `current`), so a superseded or re-admitted entry is never written from memory. No proof: {state:'none'}; no Film: {state:'absent'}.
// The event identity is the committed generation (the admission has an observation key only when Discovery recorded one: it is not invented); the digest binds the value, the source evidence and the resolver inputs.
export async function applyDiscoveryLocalization(env,{tmdbId,now,replan,policy=RETRY_POLICY,expect=null}={}){
 const clock=typeof now==='function'?now:()=>now||new Date().toISOString();
 const row=await currentAdmission(database(env),tmdbId);
 if(!row)return {state:'none',receipt:false};
 // AIR-721 (P1.5b): a caller that was authorized for ONE observation binds the unit to it; any other generation or proof is `moved` and nothing is planned or written.
 if(expect){
  let proof=null;try{proof=JSON.parse(row.payload_json)?.titleSource??null;}catch{proof=null;}
  if(Number(row.generation)!==expect.generation||!proof||proof.observedAt!==expect.observedAt||proof.languageValue!==expect.languageValue)return {state:'moved',receipt:false};
  // the admission's own identity (P1.5c): another holder or canonical identity is another operation
  if((expect.admissionFilmId!==undefined&&row.film_id!==expect.admissionFilmId)||(expect.canonicalIdentity!==undefined&&row.canonical_identity!==expect.canonicalIdentity))return {state:'moved',receipt:false};
 }
 const unit=await discoveryLocalizationUnit(env,row,clock());
 if(!unit)return {state:'none',receipt:false};
 if(unit.absent)return {state:'absent',receipt:false};
 // P1.5c: the Film the unit resolved (the trusted tmdb claim's holder) must be the authorized one; the commit-time witness then fences THAT Film's claim, so a holder moved after this check refuses at the write.
 if(expect&&expect.filmId!==undefined&&unit.id!==expect.filmId)return {state:'moved',receipt:false,holder:'moved'};
 return applyFilmLocalizationProjection(env,{origin:DISCOVERY_ORIGIN,event:LOCALIZATION_EVENT+Number(row.generation),input:unit.input,replan,now:clock,policy});
}
// The CURRENT admission row of a movie id: the producer's own source for every re-plan.
const currentAdmission=(db,tmdbId)=>one(db,"SELECT film_id,tmdb_id,payload_json,generation,observation_key,canonical_identity FROM discovery_admission WHERE media_kind='movie' AND tmdb_id=? AND state='current'",[String(tmdbId)]);
// The environment-bound registry for the origin's own reconcile: the receipt stores no payload, so the re-plan reads the producer's own source, the CURRENT admission row of the Film's tmdb id.
export function discoveryAdmissionRegistry(env,now){
 const replan=async receipt=>{
  const db=database(env);
  let tmdbId=/^film:tmdb:([1-9]\d{0,11})$/.exec(receipt.target.id)?.[1]||null;
  if(!tmdbId)tmdbId=(await one(db,"SELECT value FROM film_external_id WHERE film_id=? AND scheme='tmdb' AND trusted=1 AND conflicting=0",[receipt.target.id]))?.value||null;
  if(!tmdbId)return null;
  const row=await currentAdmission(db,tmdbId);
  if(!row)return null;
  // The input is rebuilt exactly as the admission opened it: a proof-bearing entry carries its verified original (or none), every other entry its title; a historical receipt keeps its own semantics and abandons when the row no longer reproduces its digest.
  let entry=null;try{entry=JSON.parse(row.payload_json);}catch{entry=null;}
  const rebuilt=entry?admissionInput('tmdb_'+tmdbId,entry,clockOf(now)()):null;
  return {tmdbId:String(tmdbId),title:rebuilt?rebuilt.title:titleOf(row.payload_json),at:clockOf(now)()};
 };
 // AIR-721: the projection-aware localization unit of the same current admission row, planned afresh (its digest then proves or abandons the receipt).
 const localizationReplan=async receipt=>{
  const db=database(env);
  const tmdbId=await tmdbOfTarget(db,receipt.target.id);
  if(!tmdbId)return null;
  const row=await currentAdmission(db,tmdbId);
  if(!row)return null;
  const unit=await discoveryLocalizationUnit(env,row,clockOf(now)());
  return unit&&!unit.absent&&unit.input.id===receipt.target.id?unit.input:null;
 };
 return operationRegistry([discoveryAdmissionOperation({replan,now:clockOf(now)}),filmLocalizationProjectionOperation({replan:localizationReplan,now:clockOf(now)})]);
}
// After one committed admission batch: `films` is the {key: entry} map handed to the writer and `written` its written keys. ONE marker read; below `open` it returns `skipped` and nothing else (the projector stays the only writer).
// At `open` it admits at most ADMIT_PER_CALL of the written films (the rest, and any admission missed because the deadline passed or a write failed, is picked up by the sweep below on this or a later call), settles the origin's own
// due receipts (bounded) and sweeps at most SWEEP_PER_CALL current movie admissions that have no trusted canonical Film. It NEVER throws: discovery keeps its own outcome; a typed refusal is counted, a failed unit keeps its pending
// receipt for the reconcile. `deadline` (epoch ms) stops the work between units.
// A `projector` route (the marker below `open`) is remembered for ROUTE_SKIP_MS per database binding, so the long `prepared` wait costs no marker read per admission batch. Only the SKIP is cached, and it can only delay canonical admission:
 // every canonical write re-reads and fences its authority inside its own batch, and the sweep admits what was missed once the marker is `open`. `routeSkipMs: 0` reads every time.
export const ROUTE_SKIP_MS=60000;
const skipUntil=new WeakMap();
export const LOCALIZATION_PER_CALL=5;
// AIR-721 catch-up of unsettled proven observations, with BOUNDED work per call (measured on a 12 000-row scratch table: the unwindowed predicate cost 733 ms, a window of the unique index (media_kind, tmdb_id) costs the rows of the window only).
// BOUNDED CONTINUATION in the ACTUAL index order. `discovery_admission.tmdb_id` is TEXT: every comparison below is the lexical order of the unique index `(media_kind, tmdb_id)`, so keys of mixed width ('1000000', '9') are ordered exactly as the index orders them.
// A call reads a window of at most LOCALIZATION_WINDOW admission keys after the stored position, tests only that range, attempts at most `limit` candidates in key order and advances the position by what it EXAMINED: past the last attempted candidate when the
// limit stopped it (refused, held and invalid candidates included, so they cannot pin the catch-up), past the window when every candidate of the window was attempted, back to the start when the end of the index is reached. The position is durable in
// `discovery_localization_position` when that staged table exists (one row, compare-and-set on `revision`: survives isolate turnover, deadline stops and interrupted calls; see migrations/staged/discovery-localization-position.sql), otherwise it is isolate-local
// (degraded: a fresh isolate restarts at the beginning until the table is applied). A lost compare-and-set only means another call advanced it first.
// Candidates are what the unit would accept: current movie admission of the canonical identity `tmdb:<id>`, explicit tmdb `ru` proof whose value equals the stored title and is Cyrillic text, a real ISO-8601 millisecond observation time (round-trips through strftime), and a trusted
// tmdb claim. SETTLED follows the projection writer's own rule (projectionSources): a stored `discovery` source row is replaced only by a STRICTLY newer observation, so a stored row whose `observed_at` is not older than the observation is settled for good (value and version
// do not matter); anything newer than the stored row, or with no row, is an open obligation.
export const LOCALIZATION_WINDOW=2000;
export const LOCALIZATION_RESERVE_MS=1000;
export const LOCALIZATION_POSITION_TABLE='discovery_localization_position';
export const LOCALIZATION_WINDOW_SQL="SELECT tmdb_id FROM discovery_admission WHERE media_kind='movie' AND tmdb_id>? ORDER BY tmdb_id LIMIT ?";
export const PENDING_LOCALIZATION_SQL="SELECT a.tmdb_id AS tmdb_id FROM discovery_admission a WHERE a.media_kind='movie' AND a.tmdb_id>? AND a.tmdb_id<=? AND a.state='current' AND a.canonical_identity='tmdb:'||a.tmdb_id AND json_extract(a.payload_json,'$.titleSource.languageBasis')='explicit' AND json_extract(a.payload_json,'$.titleSource.source')='tmdb' AND json_extract(a.payload_json,'$.titleSource.language')='ru' AND json_extract(a.payload_json,'$.titleSource.languageValue') GLOB '*[а-яёА-ЯЁ]*' AND trim(json_extract(a.payload_json,'$.title'))=json_extract(a.payload_json,'$.titleSource.languageValue') AND strftime('%Y-%m-%dT%H:%M:%fZ',json_extract(a.payload_json,'$.titleSource.observedAt'))=json_extract(a.payload_json,'$.titleSource.observedAt') AND EXISTS (SELECT 1 FROM film_external_id x WHERE x.scheme='tmdb' AND x.value=a.tmdb_id AND x.trusted=1 AND x.conflicting=0 AND NOT EXISTS (SELECT 1 FROM film_localization_source s WHERE s.film_id=x.film_id AND s.source='discovery' AND s.observed_at>=json_extract(a.payload_json,'$.titleSource.observedAt'))) ORDER BY a.tmdb_id LIMIT ?";
const isolatePosition=new WeakMap();
const positionBinding=env=>env?.DB&&typeof env.DB==='object'?env.DB:null;
async function readPosition(env){
 const db=database(env);
 try{
  const row=await one(db,'SELECT after_tmdb_id AS after, revision FROM '+LOCALIZATION_POSITION_TABLE+' WHERE id=1');
  if(row&&typeof row.after==='string')return {after:row.after,revision:Number(row.revision),durable:true};
 }catch{/* the staged table is not applied: the isolate-local position below */}
 const binding=positionBinding(env);
 return {after:(binding&&isolatePosition.get(binding))||'',revision:null,durable:false};
}
async function writePosition(env,position,after,at){
 if(position.after===after)return;
 if(position.durable){
  try{await database(env).prepare('UPDATE '+LOCALIZATION_POSITION_TABLE+' SET after_tmdb_id=?, revision=revision+1, updated_at=? WHERE id=1 AND revision=?').bind(after,at,position.revision).run();}catch{/* a lost compare-and-set or a read-only handle: the next call re-reads */}
  return;
 }
 const binding=positionBinding(env);
 if(binding)isolatePosition.set(binding,after);
}
// One bounded read: the candidates after `after` and where the window ended. `position` carries what is needed to advance.
export async function pendingLocalizations(env,{limit=LOCALIZATION_PER_CALL,window=LOCALIZATION_WINDOW,after=null}={}){
 const db=database(env);
 const position=after===null?await readPosition(env):{after,revision:null,durable:false,explicit:true};
 let from=position.after;
 let ids=(await many(db,LOCALIZATION_WINDOW_SQL,[from,window])).map(row=>row.tmdb_id);
 let wrapped=false;
 if(!ids.length&&from!==''){from='';wrapped=true;ids=(await many(db,LOCALIZATION_WINDOW_SQL,[from,window])).map(row=>row.tmdb_id);}
 if(!ids.length)return {rows:[],position,from,end:'',exhausted:true,wrapped};
 const end=ids[ids.length-1];
 const rows=await many(db,PENDING_LOCALIZATION_SQL,[from,end,limit]);
 return {rows,position,from,end,exhausted:ids.length<window,wrapped,full:rows.length>=limit};
}
// The position after a call: past what was examined. `attempted` is the last candidate key dispatched (null when none), `completed` whether every candidate of the read was dispatched.
export function nextLocalizationPosition(read,{attempted,completed}){
 if(!read.rows.length)return read.exhausted?'':read.end;
 if(!completed||read.full)return attempted??read.from;
 return read.exhausted?'':read.end;
}
export async function admitDiscoveryFilms(env,{films={},written=[],deadline=null,now,sweepLimit=SWEEP_PER_CALL,localizationLimit=LOCALIZATION_PER_CALL,admitLimit=ADMIT_PER_CALL,routeSkipMs=ROUTE_SKIP_MS}={}){
 const out={state:'done',applied:0,noop:0,refused:0,failed:0,deferred:0,swept:0,reconciled:0};
 const binding=env?.DB&&typeof env.DB==='object'?env.DB:null;
 if(binding&&routeSkipMs>0&&(skipUntil.get(binding)||0)>Date.now())return {state:'skipped',reason:'film_person_route_not_open',cached:true};
 let route;
 try{route=await writerRoute(env);}
 catch(error){return {state:'unavailable',code:String(error?.code||'error')};}
 if(route.writer!=='canonical'){
  if(binding&&routeSkipMs>0)skipUntil.set(binding,Date.now()+routeSkipMs);
  return {state:'skipped',reason:'film_person_route_not_open'};
 }
 if(binding)skipUntil.delete(binding);
 const clock=clockOf(now);
 const late=()=>Number.isFinite(deadline)&&Date.now()>=deadline;
 // the localization unit is an extra receipted write: it only starts with LOCALIZATION_RESERVE_MS left, otherwise its obligation stays derivable for the catch-up of a later call
 const tight=()=>Number.isFinite(deadline)&&Date.now()>=deadline-LOCALIZATION_RESERVE_MS;
 // The counters of the localization unit are terminal evidence: `localized` only for an applied write, `localizationSettled` for an already settled one, `localizationSuperseded` for a stale or superseded no-op; every other outcome keeps its obligation (`localizationPending`) for the catch-up below.
 const localize=async tmdbId=>{
  try{
   const done=await applyDiscoveryLocalization(env,{tmdbId,now:clock});
   if(done.state==='applied')out.localized=(out.localized||0)+1;
   else if(done.state==='noop')out.localizationSettled=(out.localizationSettled||0)+1;
   else if(done.state==='superseded')out.localizationSuperseded=(out.localizationSuperseded||0)+1;
   else if(done.state!=='none'&&done.state!=='absent')out.localizationPending=(out.localizationPending||0)+1;
  }catch(error){
   out[DISCOVERY_ADMISSION_REFUSALS.has(error?.code)?'refused':'failed']++;
  }
 };
 const settleUnit=async(input,done)=>{
  if(done.errorClass&&done.outcome==='failed'){out[DISCOVERY_ADMISSION_REFUSALS.has(done.errorClass)?'refused':'failed']++;return;}
  const retryable=admissionRetryable(done);
  const state=done.outcome==='admitted'||done.outcome==='attached'?'applied':done.outcome==='present'?'noop':retryable?'unsettled':'refused';
  if(state==='noop')out.noop++;else if(state==='refused')out.refused++;else if(state==='applied')out.applied++;else out.unsettled=(out.unsettled||0)+1;
  // AIR-721: only an entry that carries an explicit Russian title proof, and only after the film unit reached a terminal result; the film unit never depends on it and a failure here is counted, never thrown.
  if(input.titleSource&&(state==='applied'||state==='noop')){if(tight())out.localizationDeferred=(out.localizationDeferred||0)+1;else await localize(input.tmdbId);}
 };
 const unit=async input=>{
  let done;
  try{done=await reconcileDiscoveryMovie(env,input.tmdbId,{now:clock});}
  catch(error){
   if(DISCOVERY_ADMISSION_REFUSALS.has(error?.code))out.refused++;else out.failed++;
   return;
  }
  await settleUnit(input,done);
 };
 // The written films are admitted together (one plan, chunked commits); the deadline stops between chunks.
 const batch=[];
 for(const key of [...new Set(written)]){
  if(late()||batch.length>=admitLimit){out.deferred++;continue;}
  const input=admissionInput(key,films[key],clock());
  if(input)batch.push(input);
 }
 if(batch.length){
  try{
   const results=await reconcileDiscoveryMovies(env,batch.map(input=>input.tmdbId),{now:clock,deadline});
   for(const input of batch){
    const done=results.get(input.tmdbId);
    if(done)await settleUnit(input,done);else out.deferred++;
   }
  }catch{out.failed+=batch.length;}
 }
 try{
  if(!late()){const settled=await reconcileOwnOrigin(env,{origin:DISCOVERY_ORIGIN,operations:discoveryAdmissionRegistry(env,now),now:clock});out.reconciled=Number(settled?.considered??settled?.results?.length??0);}
 }catch{out.failed++;}
 try{
  if(!late()&&sweepLimit>0){
   const rows=await many(database(env),"SELECT a.tmdb_id AS tmdb_id,a.payload_json AS payload_json FROM discovery_admission a WHERE a.state='current' AND a.media_kind='movie' AND NOT EXISTS (SELECT 1 FROM film_external_id e WHERE e.scheme='tmdb' AND e.value=a.tmdb_id AND e.trusted=1 AND e.conflicting=0) ORDER BY random() LIMIT ?",[sweepLimit]);
   for(const row of rows){
    if(late())break;
    out.swept++;
    let entry=null;
    try{entry=JSON.parse(row.payload_json);}catch{entry=null;}
    const input=admissionInput('tmdb_'+row.tmdb_id,entry,clock());
    if(input)await unit(input);
   }
  }
 }catch{out.failed++;}
 // AIR-721 catch-up: current movie admissions that carry an explicit Russian proof whose Film (found by its trusted tmdb id) holds no `discovery` source row of that value. The historical admissions have no proof, so they never match
 // (no census, no backfill); a settled one never matches again. Bounded by LOCALIZATION_PER_CALL and the deadline; the obligation is derived from the data, so an interrupted, deferred, held or refused unit is picked up by a later call.
 try{
  if(!tight()&&localizationLimit>0){
   const read=await pendingLocalizations(env,{limit:localizationLimit});
   let attempted=null,completed=true;
   for(const row of read.rows){
    if(tight()){out.localizationDeferred=(out.localizationDeferred||0)+1;completed=false;break;}
    out.localizationSwept=(out.localizationSwept||0)+1;
    attempted=row.tmdb_id;
    await localize(row.tmdb_id);
   }
   // advance by what was EXAMINED, whatever the outcomes were (refused, held, superseded and unproven candidates are passed over); a deadline stop keeps the position at the last attempted candidate
   await writePosition(env,read.position,nextLocalizationPosition(read,{attempted,completed}),clock());
  }
 }catch{out.failed++;}
 return out;
}
