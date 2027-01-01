// AIR-807 / ADR 0241 (Accepted), slice S2. The ONE admission commit and the cross-scheme reservation. DORMANT: nothing imports this module from a Worker route, job, cron, producer or Admin action, it is not bundled, it
// writes nothing at import, and at the admission marker `r2` or `closed` (or while the marker migration is absent) every entry point refuses BEFORE its first effect (`letterboxd_admission_closed`). It adds no table, queue,
// scheduler, flag, schema or SQL file and makes no external call: it composes the existing fenced `mutateFilm` batch, canonical receipts, operation-key protocol, evidence ledger and admission/ledger predicates.
//
// WHAT IT DECIDES (decisions 2, 3, 5 and 7 of ADR 0241):
// 1. OWNER SETS. Every VERIFIED claim of the input (the movie TMDB id as `tmdb`, the Letterboxd id as `letterboxd`) is resolved to the Film that holds it as a trusted, non-conflicting claim, following `film_redirect`.
//    - no holder of either claim and a valid proof: MINT `film:tmdb:<n>` (a stable entity key, ADR 0217 decision 4). The ONLY case that creates a Film;
//    - exactly one distinct owner: REUSE it whatever its id looks like (`film:<lid>`, a slug, a non-literal id) and add only the claims the proof verified;
//    - two distinct owners: `conflict`, nothing written, no merge;
//    - a holder that is untrusted, conflicting, retired, redirected into nothing or under a ledger veto is NOT an empty owner set: it is a refusal, never a mint;
//    - an owner that already holds a DIFFERENT trusted value of a single-valued scheme (`tmdb`, `letterboxd`): `conflict` (the partial unique index does not stop it, the batch asserts it).
//    An existing Film with only one of the two claims is not blocked in its lifecycle; the missing claim is added here only because THIS proof verified it, and is never manufactured otherwise.
// 2. ONE FENCED BATCH: the Film, every verified claim, the proof digest on each claim, the admission row, the evidence row of the pair's page check and the receipt tail of BOTH owned receipts (the lid key and the tmdb key) commit
//    together or not at all. The proof envelope is validated at the write boundary, whoever built the plan: the acquired pair must name the requested movie and lid (a contradictory field is refused, never replaced), the evidence is
//    the positive `same_work` page check of THIS pair rooted in THIS digest with a recomputed key (a new check without it is refused, an owed one is handed back), and the plan, the two marks (exactly the two required keys, the
//    pair's content digest, the Film's target and planned revision) are bound to the proof.
//    Re-asserted INSIDE the batch (not only read before it): marker generation, admission marker `d1` generation, absence of the target for a mint and existence for an attach, the revision, the redirect chain and that the target is
//    no redirect source, the holder and count of each claim, the single-valued guards, retirement, the ledger veto (through the ledger's own guard), the lid-only table, the admission-row keep-first predicates, the exact provenance
//    of each claim just written (read as JSON), the exact evidence proposition, and each owned receipt (pending, this request, this attempt, inside its window).
//    A failed assertion fails the whole batch; the coordinator re-reads and re-plans in a new reservation (a Film that now exists becomes an attach or present outcome).
//    A single applied receipt is history, not completion: a key settles only when the CURRENT full-pair read is already complete (both claims, admission row, no veto); otherwise a new attempt attaches the missing facts.
//    A TMDB-only admission (ADR 0256) is the one exception: one key `admission:tmdb:<n>`, the Film and the trusted tmdb claim, nothing about Letterboxd. That receipt never settles a later pair, and a pair receipt never settles a TMDB-only admission.
// 3. ORDERED RESERVATION, NO HOLD-AND-WAIT. `admission:lid:<lid>` and `admission:tmdb:<n>` live under the ONE existing admission origin. Keys are acquired in ascending string order (`lid` before `tmdb`), nesting the higher key
//    inside the run of the lower one; an attempt never waits on a lower key while holding a higher one. LID-first and TMDB-first are symmetric: the attempt holds the key of what it knows while the caller's bounded `acquire` learns the
//    other identity and its evidence, then RELEASES the hold (a receipt's target is immutable and the pair's Film is known only now), keeps the acquired pair in the attempt (`pendingPair`/`pendingEvidence`, returned on every outcome
//    that did not commit; nothing is queued) and reserves lid then tmdb. It is never acquired twice by one call, a replan reuses it, and a live reservation of the held key is `wait` (nonblocking: it never sleeps, steals or polls, and
//    `acquire` is not called). A release that cannot be confirmed is `unknown`, never proceeded past. A moved admission marker is systemic (`film_person_generation_moved`): the attempt's pin is never refreshed.
// WHAT IT DOES NOT DO: no Watchlist, Diary, rated, inferred or Producer wiring, and this module does not import the Discovery adapter or the Discovery producer.
// The direct TMDB-movie entry (`admitUnified({tmdb, proof})`, ADR 0256) re-reads the current `discovery_admission` row, derives eligibility and the original title
// from that stored payload, and commits only when the caller's digest is that derivation. The batch asserts those exact payload bytes. The dormant adapter calls
// this entry. No `proven_absent`, lid-only or absence rule; no reverse lookup. A pair proof is still a `page_check`. A TMDB-movie proof is `discovery_admission`.
// A bare-id hash, a caller-supplied title, or a proof whose row is excluded or not a movie is refused. The raw payload is never stored on the claim.
import {assertWritable,database,failed,many,one,readAuthority} from './film-person-authority.js';
import {fenced} from './canonical-mutations.js';
import {RETRY_POLICY,digestOf,markFailedAttempt,reserveKeyedReceipts} from './canonical-receipts.js';
import {OPERATION_KEY_ROUNDS,filmWitnessSpecs,keyedRequestIdOf,ownedAttemptCondition,reconcileOperationKey,runOperationKey} from './receipt-operation-key.js';
import {FILM_ADMISSION_OPERATION,RATED_ADMISSION_ORIGIN} from './canonical-rated-admission-producer.js';
import {admissionClosedError,admissionRoute,authorityAssertion,d1BatchCondition,readAdmissionAuthority} from './letterboxd-admission-authority.js';
import {admissionOperationKey} from './letterboxd-admission-d1.js';
import {hasLidAdmissionTable,placeIndex} from './film-admission.js';
import {planFilmSearchIndexUnit} from './film-search-index-unit.js';
import {PAGE_CHECK_ROUTES,evidenceInsertStatement,evidenceKeyOf,evidencePropositionCondition,evidencePropositionRecorded,identityEvidenceStatus,initialSliceShape} from './identity-evidence.js';
import {claimLedgerEligibleProofGuard,claimLedgerGuardStatement,readClaimLedgerDecision} from './claim-ledger-veto.js';
import {policyExcludedPresentedFilm as presentedFilmPolicy} from './presented-film-policy.js';

export const UNIFIED_ADMISSION_ORIGIN=RATED_ADMISSION_ORIGIN;
export const UNIFIED_ADMISSION_SOURCE='unified_admission';
export const UNIFIED_RECEIPT_KEY='d1';
// The schemes whose trusted value is single-valued on one Film (ADR 0241 decision 3, rule 5).
export const SINGLE_VALUED_SCHEMES=Object.freeze(['tmdb','letterboxd']);
export const TV_SINGLE_VALUED_SCHEMES=Object.freeze(['tmdb_tv','letterboxd']);
const pairSchemes=scheme=>scheme==='tmdb_tv'?TV_SINGLE_VALUED_SCHEMES:SINGLE_VALUED_SCHEMES;
const identityScheme=scheme=>scheme==='tmdb_tv'?'tmdb_tv':'tmdb';
const objectKindOf=scheme=>scheme==='tmdb_tv'?'tmdb_tv':'tmdb_movie';
const canonicalOf=(scheme,id)=>identityScheme(scheme)+':'+id;
// The only proof kind. A raw source id, an inferred title/year pair or a candidate is never a proof (ADR 0241 decision 4).
export const PROOF_KINDS=Object.freeze(['page_check']);
export const ROUNDS=3;
export const REDIRECT_HOPS=8;
// Failures that stop a whole pass (the marker, the fence, the database), as opposed to one Film's typed refusal (ADR 0228, AIR-711).
export const SYSTEMIC=Object.freeze(new Set(['letterboxd_admission_closed','letterboxd_admission_unavailable','film_person_not_open','film_person_held','film_person_fence','film_person_unavailable','film_person_generation_moved','letterboxd_epoch_fence','receipt_schema_missing','receipt_baseline_missing','receipt_operation_key_missing','receipt_operation_key_invalid']));

const TMDB=/^[1-9]\d{0,11}$/;
const LID=/^[A-Za-z0-9_-]{1,80}$/;
const HEX64=/^[0-9a-f]{64}$/;
const SHORT=/^[A-Za-z0-9_-]{1,40}$/;
// Both bind the movie id twice. An owner retirement, or an id its Film left because TMDB removed it (`tmdb_dead`, ADR 0305).
const RETIRED_GUARD="NOT EXISTS (SELECT 1 FROM tmdb_retirement_decision r WHERE r.movie_id=? AND r.kind='retire' AND NOT EXISTS (SELECT 1 FROM tmdb_retirement_decision s WHERE s.supersedes_seq=r.seq)) AND NOT EXISTS (SELECT 1 FROM film_external_id WHERE scheme='tmdb_dead' AND value=?)";
const RETIRED_SQL='SELECT 1 AS hit WHERE NOT ('+RETIRED_GUARD+')';
// AIR-1200: the same question for a movie id that is about to be added by the owner.
export async function retiredTmdbMovie(env,tmdb){return !!await one(database(env),RETIRED_SQL,[String(tmdb),String(tmdb)]);}
// A movie admission row that is not current is an exclusion: neither «Это он» (ADR 0313) nor a Collections import (ADR 0321, amendment 2027-01-01) admits that movie id.
export async function excludedTmdbMovie(env,tmdb){return (await many(database(env),"SELECT state FROM discovery_admission WHERE media_kind='movie' AND tmdb_id=?",[String(tmdb)])).some(row=>row.state!=='current');}
const stable=value=>JSON.stringify(value===undefined?null:value);
const clockOf=now=>typeof now==='function'?now:()=>(now||new Date().toISOString());
const own=row=>Number(row.trusted)===1&&Number(row.conflicting)===0;
// AIR-826: bounded stage diagnostics over CLOSED vocabularies. Every field of a log line is a member of a fixed set (anything else is `other`), a boolean, null or a bounded integer: no id, slug, proof, token, bound value or
// free-form text can reach it. The `stage` is the LAST stage this admission reached (set by the code before each boundary, never derived from an exception), so it survives an exception that the receipt layer converts into a
// `failed`/`unknown` outcome; it does not claim a failure happened before or after the commit by itself. Logging is best effort and never changes an outcome or an exception.
const inSet=(set,value)=>set.has(value)?value:'other';
const STAGES=Object.freeze({authority:'authority',initialPlan:'initial_plan',reserveFirst:'reserve_first',reserveSecond:'reserve_second',freshPlan:'fresh_plan',acquire:'acquire',commit:'commit',receipt:'receipt'});
const OUTCOME_CODES=new Set(['admitted','attached','present','conflict','refused','wait','redirect','source_unavailable','deferred','unknown','failed','history_exhausted']);
const REASON_CODES=new Set(['not_proved','in_flight','contended','release_uncertain','target_moved','revision_moved','mint_id_occupied','canonical_identity_mismatch','claim_held_untrusted_or_conflicting','code_on_other_film','evidence_ledger_absent','evidence_not_in_force','film_has_untrusted_claim','identity_collision','ledger_refuted','lid_only_present','other_code_on_film','redirect_survivor_missing','second_trusted_value','split_owners','tmdb_retired','not_verified','film_person_precondition','film_person_revision_conflict','proof_digest_mismatch','proof_not_authoritative','source_unavailable','policy_excluded','not_eligible','not_a_current_movie','source_moved','source_payload_missing','payload','canonical_identity','generation']);
const ERROR_CODES=new Set(['film_person_unavailable','film_person_fence','film_person_precondition','film_person_revision_conflict','film_person_bounded','film_person_reference','film_person_held','film_person_not_open','film_person_generation_moved','film_person_redirect','identity_collision','credit_ordinal_conflict','person_role_collision','person_key_claim_conflict','letterboxd_epoch_fence','letterboxd_admission_closed','letterboxd_admission_unavailable','operation_key_history_exhausted','operation_key_history_oversized','operation_key_moved','operation_key_in_flight','receipt_schema_missing','receipt_baseline_missing','receipt_conflict','admission_not_verified','admission_released','superseded_by_retry']);
const CAUSE_CLASSES=[['too_many_requests',/too many (api )?requests|too many subrequests/i],['cpu_time',/cpu time limit/i],['memory',/memory limit/i],['overloaded',/overloaded/i],['timeout',/time(d)? ?out|timeout/i],['connection',/network connection lost|connection (lost|reset|closed)/i],['reset',/db reset|was reset/i],['constraint_check',/CHECK constraint failed/i],['constraint_unique',/UNIQUE constraint failed/i],['constraint_foreign_key',/FOREIGN KEY constraint failed/i],['trigger_abort',/RAISE|trigger/i],['sql_error',/SQLITE_|D1_ERROR|syntax error|no such (table|column)/i]];
const causeClassOf=value=>{const text=String(value??'');for(const [name,pattern] of CAUSE_CLASSES)if(pattern.test(text))return name;return 'other';};
const schemeOfKey=key=>typeof key==='string'&&key.startsWith('admission:lid:')?'lid':typeof key==='string'&&key.startsWith('admission:tmdb_tv:')?'tmdb_tv':'tmdb';
const stageLog=(event,fields)=>{try{console.log(JSON.stringify({event,...fields}));}catch{}};
const stageFields=trace=>({stage:trace?.stage??null,role:trace?.role??null,scheme:trace?.scheme??null});
const mintId=(tmdb,scheme='tmdb')=>scheme==='tmdb_tv'?'film:tmdb_tv:'+tmdb:'film:tmdb:'+tmdb;
export const keyOfScheme=(scheme,value)=>scheme==='lid'?admissionOperationKey({lid:value}):scheme==='tmdb_tv'?'admission:tmdb_tv:'+value:'admission:tmdb:'+value;

// Pure. The keys of the identities an attempt knows, in the total order of decision 7 (string order of the key: `admission:lid:` before `admission:tmdb:` / `admission:tmdb_tv:`).
export function admissionKeysOf({lid=null,tmdb=null,scheme='tmdb'}={}){
 const keys=[];
 if(lid!==null&&lid!==undefined){if(!LID.test(String(lid)))throw failed('film_person_invalid');keys.push(keyOfScheme('lid',String(lid)));}
 if(tmdb!==null&&tmdb!==undefined){if(!TMDB.test(String(tmdb)))throw failed('film_person_invalid');keys.push(keyOfScheme(identityScheme(scheme),String(tmdb)));}
 if(!keys.length)throw failed('film_person_invalid');
 return [...new Set(keys)].sort();
}

// Pure. The proof of a VERIFIED pair: a movie TMDB id and a Letterboxd id that one page check named, with the digest of that check. -> {ok:true, proof} | {ok:false, reason}. Never a title/year match or a raw id.
export function verifiedPair(input){
 const refuse=reason=>({ok:false,reason});
 if(!input||typeof input!=='object'||Array.isArray(input))return refuse('not_verified');
 const tmdb=typeof input.tmdb==='number'?String(input.tmdb):input.tmdb;
 if(typeof tmdb!=='string'||!TMDB.test(tmdb))return refuse('invalid_tmdb');
 if(input.scheme!==undefined&&input.scheme!=='tmdb'&&input.scheme!=='tmdb_tv')return refuse('invalid_scheme');
 const scheme=input.scheme==='tmdb_tv'?'tmdb_tv':'tmdb';
 if(typeof input.lid!=='string'||!LID.test(input.lid)||input.lid.startsWith('tmdb_'))return refuse('invalid_lid');
 if(!PROOF_KINDS.includes(input.kind))return refuse('proof_kind_not_allowed');
 if(typeof input.proofDigest!=='string'||!HEX64.test(input.proofDigest))return refuse('proof_digest_missing');
 // S2 cannot establish that a short code names the same page as the lid (that is the adapter's page check, S1/S4): the source code is the lid, anything else is refused, never replaced.
 const code=input.sourceCode===undefined?input.lid:input.sourceCode;
 if(typeof code!=='string'||!SHORT.test(code))return refuse('invalid_source_code');
 if(code!==input.lid)return refuse('source_code_mismatch');
 return {ok:true,proof:{tmdb,scheme,lid:input.lid,kind:input.kind,proofDigest:input.proofDigest,sourceCode:code,
  title:typeof input.title==='string'&&input.title.trim()?input.title.trim():null,year:Number.isInteger(input.year)?input.year:null}};
}

// The only TMDB-movie proof kind (ADR 0256 decision 4). It is not a page check and it is not added to PROOF_KINDS, so a pair cannot use it.
export const TMDB_MOVIE_PROOF_KIND='discovery_admission';
const OBSERVATION_KEY=/^[^\u0000-\u001f]{1,200}$/;

// ADR 0275 decision 4: a movie named by the owner's Diary feed and verified by a fresh TMDB movie document. It has no stored source row; the digest binds the source, the id and the title read.
export const TMDB_DIARY_PROOF_KIND='letterboxd_diary_tmdb';
export const tmdbDiaryProofDigest=({tmdb,title})=>digestOf({source:'letterboxd_diary',tmdb:String(tmdb),canonicalIdentity:'tmdb:'+tmdb,title:title??null});

// ADR 0321 decision 6: a movie a Collections import item named and verified by a fresh TMDB movie document. No Discovery row; the digest binds the source, the id, the import and the item key.
export const TMDB_COLLECTIONS_PROOF_KIND='collections_import';
export const collectionsProofDigest=({sourceKey,tmdb,importKey,itemKey})=>digestOf({source:'collections_import',collectionSource:sourceKey,tmdb:String(tmdb),importKey,itemKey});
const COLLECTIONS_ITEM_SQL="SELECT 1 AS hit FROM collection_import p JOIN collection_import_item i ON i.import_key=p.import_key WHERE p.import_key=? AND p.source_key=? AND p.state='open' AND i.item_key=? AND i.tmdb_id=?";

// ADR 0337: a movie id of an approved owner command, verified by a fresh TMDB movie document. It creates Films only; the digest binds the id, the command and the facts read.
export const TMDB_OWNER_PROOF_KIND='owner_manual';
export const ownerProofDigest=({tmdb,commandKey,manifestDigest,documentDigest,title})=>digestOf({source:'owner_manual',tmdb:String(tmdb),commandKey,manifestDigest,documentDigest,title});

// Pure (async for the digest). The source-bound digest of a verified Discovery movie: source, TMDB id, canonical identity, committed generation, observation key
// where one was recorded, and the title the producer's unit already reads. Never a hash of the bare id. The caller passes these facts; this function hashes them.
export function tmdbMovieProofDigest(facts){
 const tmdb=typeof facts?.tmdb==='number'?String(facts.tmdb):facts?.tmdb;
 if(typeof tmdb!=='string'||!TMDB.test(tmdb))throw invalidBecause('invalid_tmdb');
 const observationKey=facts.observationKey??null;
 if(observationKey!==null&&(typeof observationKey!=='string'||!OBSERVATION_KEY.test(observationKey)||observationKey.startsWith('film:')||observationKey.startsWith('person:')))throw invalidBecause('observation_key');
 if(!Number.isSafeInteger(facts.generation)||facts.generation<0)throw invalidBecause('generation');
 const title=facts.title==null?null:facts.title;
 if(title!==null&&(typeof title!=='string'||!title.trim()))throw invalidBecause('title');
 return digestOf({source:'discovery',tmdb,canonicalIdentity:'tmdb:'+tmdb,generation:facts.generation,observationKey,title:title===null?null:title.trim()});
}

// Pure. A verified eligible TMDB movie with no Letterboxd id. The digest is recomputed and must match; a supplied hash of anything else is `proof_digest_mismatch`.
export async function verifiedTmdbMovie(input){
 const refuse=reason=>({ok:false,reason});
 if(!input||typeof input!=='object'||Array.isArray(input))return refuse('not_verified');
 if(input.lid!==undefined&&input.lid!==null)return refuse('lid_not_allowed');
 const tmdb=typeof input.tmdb==='number'?String(input.tmdb):input.tmdb;
 if(typeof tmdb!=='string'||!TMDB.test(tmdb))return refuse('invalid_tmdb');
 if(input.kind===TMDB_DIARY_PROOF_KIND){
  const diaryTitle=typeof input.title==='string'?input.title.trim():'';
  if(input.source!=='letterboxd_diary')return refuse('source_not_diary');
  if(input.canonicalIdentity!=='tmdb:'+tmdb)return refuse('canonical_identity');
  if(!diaryTitle)return refuse('title');
  if(input.proofDigest!==await tmdbDiaryProofDigest({tmdb,title:diaryTitle}))return refuse('proof_digest_mismatch');
  return {ok:true,proof:{tmdb,kind:input.kind,proofDigest:input.proofDigest,source:'letterboxd_diary',canonicalIdentity:'tmdb:'+tmdb,generation:null,observationKey:null,title:diaryTitle}};
 }
 if(input.kind===TMDB_COLLECTIONS_PROOF_KIND){
  const {sourceKey,importKey,itemKey}=input,listed=typeof input.title==='string'?input.title.trim():'';
  if(input.source!=='collections_import')return refuse('source_not_collections');
  if(input.canonicalIdentity!=='tmdb:'+tmdb)return refuse('canonical_identity');
  if(!listed)return refuse('title');
  if([sourceKey,importKey,itemKey].some(value=>typeof value!=='string'||!value))return refuse('import_item');
  if(input.proofDigest!==await collectionsProofDigest({sourceKey,tmdb,importKey,itemKey}))return refuse('proof_digest_mismatch');
  return {ok:true,proof:{tmdb,kind:input.kind,proofDigest:input.proofDigest,source:'collections_import',canonicalIdentity:'tmdb:'+tmdb,generation:null,observationKey:null,title:listed,sourceKey,importKey,itemKey}};
 }
 if(input.kind===TMDB_OWNER_PROOF_KIND){
  const {commandKey,manifestDigest,documentDigest}=input,read=typeof input.title==='string'?input.title.trim():'';
  if(input.source!=='owner_manual')return refuse('source_not_owner');
  if(input.canonicalIdentity!=='tmdb:'+tmdb)return refuse('canonical_identity');
  if(!read)return refuse('title');
  if(typeof commandKey!=='string'||!commandKey||[manifestDigest,documentDigest].some(value=>typeof value!=='string'||!HEX64.test(value)))return refuse('owner_command');
  if(input.proofDigest!==await ownerProofDigest({tmdb,commandKey,manifestDigest,documentDigest,title:read}))return refuse('proof_digest_mismatch');
  return {ok:true,proof:{tmdb,kind:input.kind,proofDigest:input.proofDigest,source:'owner_manual',canonicalIdentity:'tmdb:'+tmdb,generation:null,observationKey:null,title:read,commandKey,manifestDigest,documentDigest}};
 }
 if(input.kind!==TMDB_MOVIE_PROOF_KIND)return refuse('proof_kind_not_allowed');
 if(input.source!=='discovery')return refuse('source_not_discovery');
 if(input.canonicalIdentity!=='tmdb:'+tmdb)return refuse('canonical_identity');
 if(!Number.isSafeInteger(input.generation)||input.generation<0)return refuse('generation');
 const observationKey=input.observationKey===undefined?null:input.observationKey;
 if(observationKey!==null&&(typeof observationKey!=='string'||!OBSERVATION_KEY.test(observationKey)||observationKey.startsWith('film:')||observationKey.startsWith('person:')))return refuse('observation_key');
 const title=input.title==null?null:input.title;
 if(title!==null&&(typeof title!=='string'||!title))return refuse('title');
 const normalizedTitle=typeof title==='string'?title.trim():null;
 if(typeof title==='string'&&!normalizedTitle)return refuse('title');
 let digest;
 try{digest=await tmdbMovieProofDigest({tmdb,generation:input.generation,observationKey,title:normalizedTitle});}
 catch(error){return refuse(error.reason||'not_verified');}
 if(typeof input.proofDigest!=='string'||input.proofDigest!==digest)return refuse('proof_digest_mismatch');
 return {ok:true,proof:{tmdb,kind:input.kind,proofDigest:digest,source:'discovery',canonicalIdentity:'tmdb:'+tmdb,generation:input.generation,observationKey,title:normalizedTitle}};
}

// The current movie row the TMDB-only proof is derived from. The adapter does not import this module's caller, and this module does not import the adapter or the producer.
const CURRENT_MOVIE_SQL="SELECT film_id,tmdb_id,media_kind,canonical_identity,observation_key,generation,state,payload_json FROM discovery_admission WHERE media_kind='movie' AND tmdb_id=? AND state='current'";
const RUSSIAN_TEXT=/[а-яё]/i;
const plainValue=value=>!!value&&typeof value==='object'&&!Array.isArray(value);

// The original title `admissionInput` / `titleSourceOf` would admit from this entry. A proved Russian title contributes only its originalTitle, which may be absent;
// anything else keeps the entry title. tests/film-admission-tmdb-first.mjs compares the two so the copy cannot drift.
function discoveryOriginalTitle(entry){
 const localized=typeof entry.title==='string'?entry.title:null;
 const record=plainValue(entry)?entry.titleSource:null;
 const value=typeof localized==='string'?localized.trim():'';
 const proved=plainValue(record)&&record.source==='tmdb'&&record.language==='ru'&&record.languageBasis==='explicit'&&!!value&&record.languageValue===value&&RUSSIAN_TEXT.test(value)&&typeof record.observedAt==='string'&&!Number.isNaN(Date.parse(record.observedAt));
 if(!proved)return localized;
 const originalTitle=typeof record.originalTitle==='string'&&record.originalTitle.trim()?record.originalTitle.trim():null;
 return originalTitle;
}

// The proof facts of one committed current movie row, derived from the stored payload. TV, a mismatched identity and an excluded presentation are refusals.
// `payloadJson` is the exact stored text so the commit can assert those bytes; it is not written onto the claim and it is not a new fetch.
export function proofFromDiscoveryRow(row){
 const refuse=reason=>({ok:false,reason});
 if(!row||typeof row!=='object'||row.state!=='current'||row.media_kind!=='movie')return refuse('not_a_current_movie');
 const tmdb=String(row.tmdb_id??'');
 if(!tmdb||!TMDB.test(tmdb)||row.canonical_identity!=='tmdb:'+tmdb)return refuse('canonical_identity');
 if(typeof row.payload_json!=='string'||!row.payload_json)return refuse('payload');
 let entry=null;
 try{entry=JSON.parse(row.payload_json);}catch{return refuse('payload');}
 if(!plainValue(entry))return refuse('payload');
 if(String(entry.tmdbId??'')!==tmdb||entry.canonicalIdentity!=='tmdb:'+tmdb||entry.mediaType==='tv'||entry.kind==='tv')return refuse('not_eligible');
 if(typeof presentedFilmPolicy!=='function')throw failed('film_person_unavailable');
 if(presentedFilmPolicy(entry)===true)return refuse('policy_excluded');
 const generation=Number(row.generation);
 if(!Number.isSafeInteger(generation)||generation<0)return refuse('generation');
 const observationKey=row.observation_key==null?null:String(row.observation_key);
 return {ok:true,facts:{tmdb,generation,observationKey,title:discoveryOriginalTitle(entry)},payloadJson:row.payload_json};
}

// The authoritative proof of one movie: the current row, re-read here, with eligibility and the original title derived from its payload. A missing row, an excluded
// presentation or a payload that is not an eligible movie is a refusal. The caller cannot supply a substitute payload.
export async function authoritativeTmdbMovie(env,tmdb){
 const id=typeof tmdb==='number'?String(tmdb):tmdb;
 if(typeof id!=='string'||!TMDB.test(id))return {ok:false,reason:'invalid_tmdb'};
 const row=await one(database(env),CURRENT_MOVIE_SQL,[id]);
 if(!row)return {ok:false,reason:'source_unavailable'};
 const built=proofFromDiscoveryRow(row);
 if(!built.ok)return built;
 const raw=built.facts.title;
 const title=typeof raw==='string'?raw.trim():null;
 if(typeof raw==='string'&&!title)return {ok:false,reason:'title'};
 let proofDigest;
 try{proofDigest=await tmdbMovieProofDigest({tmdb:id,generation:built.facts.generation,observationKey:built.facts.observationKey,title});}
 catch(error){return {ok:false,reason:error.reason||'not_verified'};}
 return {ok:true,proof:{tmdb:id,kind:TMDB_MOVIE_PROOF_KIND,proofDigest,source:'discovery',canonicalIdentity:'tmdb:'+id,generation:built.facts.generation,observationKey:built.facts.observationKey,title,payloadJson:built.payloadJson}};
}

const invalidBecause=reason=>{const error=failed('film_person_invalid');error.reason=reason;return error;};

// Pure (async only for the key). The evidence of a NEWLY ACQUIRED verified pair (decision 2): exactly the positive `same_work(letterboxd_lid, tmdb_movie)` page check of THIS proof, rooted in THIS proof's digest, with its key
// recomputed from the row by the ledger's own helper. Anything else (another lid or movie, a restriction or refutation, another method, a forged key) is refused, never inserted. -> null | reason
export async function evidenceFault(proof,evidence){
 if(!evidence||typeof evidence!=='object'||!evidence.row||typeof evidence.evidenceKey!=='string')return 'evidence_missing';
 const r=evidence.row;
 let key;
 try{key=await evidenceKeyOf(r);}catch{return 'evidence_invalid';}
 if(key!==evidence.evidenceKey)return 'evidence_key_mismatch';
 if(!initialSliceShape(r))return 'evidence_out_of_slice';
 if(r.relation!=='same_work'||r.polarity!=='asserts'||r.method!=='page_check'||r.origin!=='live'||!PAGE_CHECK_ROUTES.includes(r.route))return 'evidence_not_a_page_check';
 if(r.subjectKind!=='letterboxd_lid'||r.subjectValue!==proof.lid||r.objectKind!==objectKindOf(proof.scheme)||r.objectValue!==proof.tmdb)return 'evidence_names_another_pair';
 if(r.sourceRoot!==proof.proofDigest)return 'evidence_not_linked_to_proof';
 return null;
}

async function redirectChain(db,id){
 const chain=[];
 let current=id;
 for(let hop=0;hop<=REDIRECT_HOPS;hop++){
  const row=await one(db,'SELECT to_film_id FROM film_redirect WHERE from_id=?',[current]);
  if(!row)return {id:current,chain};
  chain.push([current,row.to_film_id]);
  current=row.to_film_id;
 }
 throw failed('film_person_redirect');
}

// Read-only. The holders of the verified claims, after redirects. -> {schemes:{tmdb:{value,holder,resolved,chain,blocked}, letterboxd?:{...}}}
// `holder` is the Film whose trusted, non-conflicting row carries the value (null: no row at all); `blocked` is a row that is untrusted or conflicting, or a second row beside the owner's: never an empty set.
export async function resolveOwners(env,{tmdb,lid=null,scheme='tmdb'}={}){
 const db=database(env);
 if(!db)throw failed('film_person_unavailable');
 const wanted=[[identityScheme(scheme),String(tmdb)]];
 if(lid!==null&&lid!==undefined)wanted.push(['letterboxd',String(lid)]);
 const schemes={};
 for(const [scheme,value] of wanted){
  const rows=await many(db,'SELECT film_id,trusted,conflicting FROM film_external_id WHERE scheme=? AND value=?',[scheme,value]);
  const trusted=rows.filter(own);
  const holder=trusted.length===1?trusted[0].film_id:null;
  const blocked=rows.length>0&&(trusted.length!==1||rows.length!==1);
  let resolved=null,chain=[];
  if(holder){const followed=await redirectChain(db,holder);resolved=followed.id;chain=followed.chain;}
  schemes[scheme]={value,holder,resolved,chain,blocked,rows:rows.length};
 }
 return {schemes};
}

const outcomeOf=(outcome,base,extra={})=>({outcome,tmdb:base.tmdb,lid:base.lid??null,...(base.scheme?{scheme:base.scheme}:{}),...extra});

// Read-only. The plan of ONE admission against D1. `lid` may be null (a TMDB-first attempt that holds only the movie id: it plans the target to reserve). The outcome:
//   mint | attach | present   what the commit would do (`add`: the claims it would write, `id`, `revision`, `holders`, `chains`)
//   conflict                  nothing is written; `reason` names why (split_owners, second_trusted_value, claim_held_untrusted_or_conflicting, film_has_untrusted_claim, tmdb_retired, lid_only_present, code_on_other_film, other_code_on_film, ledger_refuted)
//   refused                   the ledger does not prove the pair (not_proved): never a mint, never a conflict of owners
//   redirect                  a redirect that does not resolve: non-terminal, repeated later
export async function planUnifiedAdmission(env,{tmdb,lid=null,evidence=null,scheme='tmdb'}={}){
 const t=typeof tmdb==='number'?String(tmdb):tmdb;
 if(typeof t!=='string'||!TMDB.test(t))throw failed('film_person_invalid');
 if(lid!==null&&lid!==undefined&&(typeof lid!=='string'||!LID.test(lid)))throw failed('film_person_invalid');
 const media=identityScheme(scheme);
 const l=lid===undefined?null:lid;
 const base={tmdb:t,lid:l,scheme:media};
 const claimedSchemes=pairSchemes(media);
 const db=database(env);
 if(!db)throw failed('film_person_unavailable');
 // The dormant lid-only Film (ADR 0217 decision 5b) is never attached or duplicated by a TMDB-proved admission.
 const lidTable=await hasLidAdmissionTable(db);
 if(l&&lidTable&&await one(db,'SELECT film_id FROM film_lid_admission WHERE lid=?',[l]))return outcomeOf('conflict',base,{reason:'lid_only_present'});
 let owners;
 try{owners=await resolveOwners(env,base);}
 catch(error){if(error?.code==='film_person_redirect')return outcomeOf('redirect',base);throw error;}
 for(const scheme of Object.keys(owners.schemes))if(owners.schemes[scheme].blocked)return outcomeOf('conflict',base,{reason:'claim_held_untrusted_or_conflicting',scheme});
 const resolved=new Set(Object.values(owners.schemes).map(item=>item.resolved).filter(Boolean));
 if(resolved.size>1)return outcomeOf('conflict',base,{reason:'split_owners',owners:[...resolved].sort()});
 if(media!=='tmdb_tv'&&await one(db,RETIRED_SQL,[t,t]))return outcomeOf('conflict',base,{reason:'tmdb_retired'});
 // The ledger veto of AIR-624 (ADR 0184): only for a full pair, only while the ledger exists. An absent row is not a refusal; an unresolved or restricted proposition is not proof.
 const ledger=l?(await identityEvidenceStatus(env))==='ready':false;
 // A pair is admitted with its evidence row (decision 2): without the ledger there is nowhere to record it and nothing is admitted.
 if(l&&!ledger)return outcomeOf('refused',base,{reason:'evidence_ledger_absent'});
 if(l){
 }
 const owner=[...resolved][0]??null;
 // A redirect chain must end in a Film that exists; the minting spelling is not an identity claim, so an id that already exists WITHOUT a verified owner is never attached or upserted by spelling.
 if(owner&&!await one(db,'SELECT 1 AS hit FROM film WHERE id=?',[owner]))return outcomeOf('conflict',base,{reason:'redirect_survivor_missing',id:owner});
 if(!owner&&await one(db,'SELECT 1 AS hit FROM film WHERE id=?',[mintId(t,media)]))return outcomeOf('conflict',base,{reason:'mint_id_occupied',id:mintId(t,media)});
 const id=owner||mintId(t,media);
 const holders={[media]:owners.schemes[media].holder,letterboxd:l?owners.schemes.letterboxd.holder:null};
 const chains=[...owners.schemes[media].chain,...(l?owners.schemes.letterboxd.chain:[])];
 // Minting over a redirect source would resurrect a merged-away Film.
 if(!owner&&await one(db,'SELECT 1 AS hit FROM film_redirect WHERE from_id=?',[id]))return outcomeOf('redirect',base,{id});
 const claimed=l?[media,'letterboxd']:[media];
 const values={[media]:t,letterboxd:l};
 // Rule 5: the target already holds a different trusted value of a claimed single-valued scheme, or an untrusted/conflicting claim of one.
 const heldRows=await many(db,"SELECT scheme,value,trusted,conflicting FROM film_external_id WHERE film_id=? AND scheme IN ('tmdb','tmdb_tv','letterboxd')",[id]);
 for(const scheme of claimed){
  if(heldRows.some(row=>row.scheme===scheme&&own(row)&&row.value!==values[scheme]))return outcomeOf('conflict',base,{reason:'second_trusted_value',scheme,id});
 }
 if(heldRows.some(row=>claimed.includes(row.scheme)&&!own(row)))return outcomeOf('conflict',base,{reason:'film_has_untrusted_claim',id});
 const film=await one(db,'SELECT canonical_identity FROM film WHERE id=?',[id]);
 if(film&&film.canonical_identity!=null&&film.canonical_identity!==canonicalOf(media,t))return outcomeOf('conflict',base,{reason:'canonical_identity_mismatch',id});
 let admission=null;
 if(l&&media!=='tmdb_tv'){
  const holder=await one(db,'SELECT film_id FROM film_rated_admission WHERE source_code=?',[l]);
  if(holder&&holder.film_id!==id)return outcomeOf('conflict',base,{reason:'code_on_other_film',id});
  admission=await one(db,'SELECT tmdb,source_code FROM film_rated_admission WHERE film_id=?',[id]);
  if(admission&&(admission.tmdb!==t||admission.source_code!==l))return outcomeOf('conflict',base,{reason:'other_code_on_film',id});
 }
 if(l&&media==='tmdb_tv'){
  const holder=await one(db,"SELECT film_id FROM film_external_id WHERE scheme='letterboxd' AND value=? AND trusted=1 AND conflicting=0",[l]);
  if(holder&&holder.film_id!==id&&!(await one(db,'SELECT 1 AS hit FROM film_redirect WHERE from_id=?',[holder.film_id])))return outcomeOf('conflict',base,{reason:'code_on_other_film',id});
 }
 // ONE ledger decision, read AFTER the owner and admission reads: the veto reason and the eligible proof come from the same statement on the same reduction (AIR-823, no split snapshot). This planner result is an ADVISORY read, not a
 // concurrency fence: an append after this statement is not seen, and the commit batch re-asserts the veto and the proof inside the fenced write (`unifiedStatements`), which is the only fence.
 const decision=l?await readClaimLedgerDecision(db,{lid:l,tmdb:t,objectKind:objectKindOf(media)}):null;
 if(decision&&decision.veto)return decision.veto.verdict==='conflict'?outcomeOf('conflict',base,{reason:'ledger_refuted',detail:decision.veto.reason}):outcomeOf('refused',base,{reason:'not_proved',detail:decision.veto.reason});
 const revision=Number((await one(db,"SELECT revision FROM canonical_revision WHERE kind='film' AND id=?",[id]))?.revision??0);
 const exists=!!film;
 const add=claimed.filter(scheme=>!holders[scheme]);
 // The lid a TMDB-first attempt may read from D1 itself: no external call is needed once the owner holds it.
 const heldLid=owner?(heldRows.find(row=>row.scheme==='letterboxd'&&own(row))?.value??null):null;
 // COMPLETE is claims, admission row AND the evidence of the relation: an eligible in-force proof stands for the pair and, when a fresh check is being admitted, that check's exact proposition is recorded. An owned Film with the
 // claims but without that evidence is an evidence-only attach, never present (the ledger veto returning null is the absence of a refusal, not proof).
 const proved=l?decision.eligible:true;
 const recorded=l&&evidence?await evidencePropositionRecorded(env,evidence):true;
 // A fresh check whose exact proposition is already stored but whose proof is NOT in force (a scoped withdrawal of the only proof, not itself withdrawn) cannot be re-established by replaying the same key: typed refusal, no write, no receipt burned.
 if(l&&evidence&&recorded&&!proved)return outcomeOf('refused',base,{reason:'evidence_not_in_force',id});
 const complete=!add.length&&!!owner&&(!l||((media==='tmdb_tv'||!!admission)&&proved&&recorded));
 return outcomeOf(complete?'present':owner?'attach':'mint',base,{id,exists,revision,holders,chains,add,heldLid,ledger,lidTable,admission:media==='tmdb_tv'?true:!!admission,proved,evidenceRecorded:recorded});
}

// Pure. The plan must be the one this proof produces: the write boundary does not trust a caller-built plan. A mint names the minting spelling and no holder; an attach names an existing owner that every holder resolves to through the stated chain.
function bindPlan(plan,proof){
 const bad=reason=>{throw invalidBecause(reason);};
 if(!plan||(plan.outcome!=='mint'&&plan.outcome!=='attach')||!plan.lid||!plan.holders||!Array.isArray(plan.chains)||!Array.isArray(plan.add)||!Number.isInteger(plan.revision))bad('plan_shape');
 if(plan.tmdb!==proof.tmdb||plan.lid!==proof.lid||identityScheme(plan.scheme)!==identityScheme(proof.scheme))bad('plan_proof_mismatch');
 const schemes=pairSchemes(proof.scheme);
 const held=schemes.filter(scheme=>plan.holders[scheme]);
 const expected=schemes.filter(scheme=>!plan.holders[scheme]);
 if(plan.add.length!==expected.length||!expected.every(scheme=>plan.add.includes(scheme)))bad('plan_add_mismatch');
 if(plan.outcome==='mint'){
  if(plan.id!==mintId(proof.tmdb,proof.scheme)||held.length||plan.exists||plan.chains.length)bad('plan_mint_mismatch');
 }else{
  if(!plan.exists||!held.length||typeof plan.id!=='string')bad('plan_attach_mismatch');
  const next=new Map(plan.chains.map(([from,to])=>[from,to]));
  for(const scheme of held){
   let current=plan.holders[scheme];
   for(let hop=0;current!==plan.id&&next.has(current)&&hop<=REDIRECT_HOPS;hop++)current=next.get(current);
   if(current!==plan.id)bad('plan_holder_not_the_owner');
  }
 }
}

// One Film upsert and one claim insert, shared by the pair batch and the TMDB-only batch so each statement exists once.
function filmUpsertStatement(id,identity,title,at){
 return ["INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES (?,1,?,?,?) ON CONFLICT(id) DO UPDATE SET canonical_identity=COALESCE(film.canonical_identity,excluded.canonical_identity),original_title=COALESCE(film.original_title,excluded.original_title),updated_at=excluded.updated_at",[id,identity,title,at]];
}
function claimInsertStatement(id,scheme,value,provenanceJson){
 return ["INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES (?,?,?,1,0,?) ON CONFLICT(film_id,scheme,value) DO NOTHING",[id,scheme,value,provenanceJson]];
}

// Pure. The statements of ONE admission batch after the head. `plan` is a mint/attach plan with a full pair; `proof` is the verifiedPair().proof; `evidence` is the planIdentityEvidence plan of the pair's page check (REQUIRED); `digest` is the content
// digest both reservations were made under; `marks` are EXACTLY the two owned receipts of the two verified identities: [{requestId,attempt,now,operationKey}] for `admission:lid:<lid>` and `admission:tmdb:<n>`.
// Every assertion is a statement of the fenced batch: a false condition sets film_person_cas.ok to 0, the CHECK fails and the batch rolls back whole.
export function unifiedStatements({plan,proof,at,requestId,admissionCondition,marks,evidence,digest}){
 bindPlan(plan,proof);
 if(typeof digest!=='string'||!HEX64.test(digest)||!evidence)throw invalidBecause('digest_or_evidence_missing');
 {
  const r=evidence.row||{};
  if(r.relation!=='same_work'||r.polarity!=='asserts'||r.method!=='page_check'||r.subjectKind!=='letterboxd_lid'||r.subjectValue!==proof.lid||r.objectKind!==objectKindOf(proof.scheme)||r.objectValue!==proof.tmdb||r.sourceRoot!==proof.proofDigest)throw invalidBecause('evidence_names_another_pair');
 }
 const required=admissionKeysOf({lid:proof.lid,tmdb:proof.tmdb,scheme:proof.scheme});
 if(!Array.isArray(marks)||marks.length!==required.length||new Set(marks.map(mark=>mark?.operationKey)).size!==required.length||!required.every(key=>marks.some(mark=>mark.operationKey===key)))throw invalidBecause('marks_are_not_the_required_pair');
 for(const mark of marks)if(!mark||typeof mark.requestId!=='string'||!mark.requestId||!Number.isInteger(mark.attempt)||mark.attempt<1||typeof mark.now!=='string'||!mark.now)throw invalidBecause('mark_shape');
 // the request id of the batch's own rows (the admission row and the evidence) is one of the two owned marks, never a free string
 if(!marks.some(mark=>mark.requestId===requestId))throw invalidBecause('request_id_is_not_an_owned_mark');
 const A=fenced.assertSql;
 const id=plan.id,t=plan.tmdb,l=plan.lid,media=identityScheme(proof.scheme),schemes=pairSchemes(media),identity=canonicalOf(media,t);
 const values={[media]:t,letterboxd:l};
 const target={kind:'film',id};
 const statements=[];
 statements.push(authorityAssertion(A,admissionCondition));
 // the target: absent for a mint, present for an attach (the minting spelling is not an identity claim and is never upserted over an existing Film), and never a redirect source
 statements.push([A(plan.outcome==='mint'?'NOT EXISTS (SELECT 1 FROM film WHERE id=?)':'EXISTS (SELECT 1 FROM film WHERE id=?)'),[id]]);
 statements.push([A('NOT EXISTS (SELECT 1 FROM film_redirect WHERE from_id=?)'),[id]]);
 // a holder that is a redirect source resolves to the owner through exactly the chain that was read, every hop of it still present
 for(const [from,to] of plan.chains)statements.push([A('EXISTS (SELECT 1 FROM film_redirect WHERE from_id=? AND to_film_id=?)'),[from,to]]);
 // owner sets: no row of either claimed value except the holder's own trusted one, and exactly that one when a holder was found
 for(const scheme of schemes){
  const holder=plan.holders[scheme]??null;
  statements.push([A('NOT EXISTS (SELECT 1 FROM film_external_id WHERE scheme=? AND value=? AND NOT (film_id IS ? AND trusted=1 AND conflicting=0))'),[scheme,values[scheme],holder]]);
  statements.push([A('(SELECT COUNT(*) FROM film_external_id WHERE scheme=? AND value=?)=?'),[scheme,values[scheme],holder?1:0]]);
  // single-valued guard: no different trusted value and no untrusted or conflicting claim of the scheme on the target
  statements.push([A('NOT EXISTS (SELECT 1 FROM film_external_id WHERE film_id=? AND scheme=? AND value<>? AND trusted=1 AND conflicting=0)'),[id,scheme,values[scheme]]]);
  statements.push([A('NOT EXISTS (SELECT 1 FROM film_external_id WHERE film_id=? AND scheme=? AND NOT (trusted=1 AND conflicting=0))'),[id,scheme]]);
 }
 statements.push([A('COALESCE((SELECT canonical_identity FROM film WHERE id=?),?)=?'),[id,identity,identity]]);
 if(media!=='tmdb_tv')statements.push([A(RETIRED_GUARD),[t,t]]);
 // the ledger veto (AIR-624), through the ledger's own guard: a pair is admitted only with the ledger present
 // AIR-826: a statement of its own (the reduction hoisted to its `WITH`), never wrapped in the assertion's nested SELECT: D1 refuses an expression tree deeper than 100.
 const guard=claimLedgerGuardStatement(l,t,objectKindOf(media));
 statements.push([guard.sql,guard.params]);
 // the dormant lid-only Film: never beside a TMDB-proved admission
 statements.push(plan.lidTable?[A('NOT EXISTS (SELECT 1 FROM film_lid_admission WHERE lid=?)'),[l]]:[A("NOT EXISTS (SELECT 1 FROM sqlite_master WHERE type='table' AND name='film_lid_admission')"),[]]);
 // keep-first of the admission row (the existing d1 writer's predicates). TV completeness is claims plus evidence: `film_rated_admission` is movie-scheme only.
 if(media!=='tmdb_tv'){
  statements.push([A('NOT EXISTS (SELECT 1 FROM film_rated_admission WHERE source_code=? AND film_id<>?)'),[proof.sourceCode,id]]);
  statements.push([A('NOT EXISTS (SELECT 1 FROM film_rated_admission WHERE film_id=? AND NOT (tmdb=? AND source_code=?))'),[id,t,proof.sourceCode]]);
 }
 // each owned attempt is still this request's pending attempt inside its window (compared with the clock of the database) AND is the reservation of THIS pair: its key, operation, target, planned revision and content digest
 for(const mark of marks){
  const owned=ownedAttemptCondition({origin:UNIFIED_ADMISSION_ORIGIN,operationKey:mark.operationKey,requestId:mark.requestId,attempt:mark.attempt});
  statements.push([A(owned.sql),owned.params]);
  statements.push([A("EXISTS (SELECT 1 FROM canonical_write_receipt WHERE request_id=? AND origin=? AND operation_key=? AND operation=? AND content_digest=? AND target_kind='film' AND target_id=? AND planned_revision=?)"),[mark.requestId,UNIFIED_ADMISSION_ORIGIN,mark.operationKey,FILM_ADMISSION_OPERATION,digest,id,plan.revision]]);
 }
 const provenance=scheme=>stable({source:UNIFIED_ADMISSION_SOURCE,adr:'0241',proofKind:proof.kind,proofDigest:proof.proofDigest,scheme,receiptKey:UNIFIED_RECEIPT_KEY});
 statements.push(filmUpsertStatement(id,identity,proof.title,at));
 for(const scheme of plan.add)statements.push(claimInsertStatement(id,scheme,values[scheme],provenance(scheme)));
 statements.push(["INSERT INTO film_alias (film_id,kind,value,provenance_json) VALUES (?,'letterboxd_short_code',?,?) ON CONFLICT(film_id,kind,value) DO NOTHING",[id,proof.sourceCode,stable({source:UNIFIED_ADMISSION_SOURCE,receiptKey:UNIFIED_RECEIPT_KEY})]]);
 if(media!=='tmdb_tv')statements.push(["INSERT INTO film_rated_admission (film_id,tmdb,source_code,archive_sha256,title,year,receipt_key,receipt_film_key,verified_at,request_id,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(film_id) DO NOTHING",[id,t,proof.sourceCode,proof.proofDigest,proof.title,proof.year,UNIFIED_RECEIPT_KEY,'tmdb_'+t,at,requestId,at]]);
 // post-conditions: both claims are the target's trusted rows; each claim written HERE carries this proof's exact provenance (read as JSON, not as a substring); the admission row names the pair
 for(const scheme of schemes)statements.push([A('EXISTS (SELECT 1 FROM film_external_id WHERE film_id=? AND scheme=? AND value=? AND trusted=1 AND conflicting=0)'),[id,scheme,values[scheme]]]);
 for(const scheme of plan.add)statements.push([A("EXISTS (SELECT 1 FROM film_external_id WHERE film_id=? AND scheme=? AND value=? AND json_extract(provenance_json,'$.source')=? AND json_extract(provenance_json,'$.proofDigest')=? AND json_extract(provenance_json,'$.scheme')=?)"),[id,scheme,values[scheme],UNIFIED_ADMISSION_SOURCE,proof.proofDigest,scheme]]);
 if(media!=='tmdb_tv')statements.push([A('EXISTS (SELECT 1 FROM film_rated_admission WHERE film_id=? AND tmdb=? AND source_code=?)'),[id,t,proof.sourceCode]]);
 // the evidence of the verified pair: inserted here, then asserted as the exact proposition (this batch's row, or an identical earlier row the keyed insert left untouched)
 statements.push(evidenceInsertStatement(evidence,{filmId:id,requestId,at}));
 const proposition=evidencePropositionCondition(evidence);
 statements.push([A(proposition.sql),proposition.params]);
 // and the relation must stand AFTER the effect: an eligible in-force proof of the pair under the AIR-624 reduction (a withdrawal between plan and commit, or a replay that restores nothing, rolls the whole batch back)
 const standing=claimLedgerEligibleProofGuard(l,t,objectKindOf(media));
 statements.push([A(standing.sql),standing.params]);
 statements.push([fenced.BUMP,['film',id,at]]);
 // the two-receipt applied tail (decision 7): AFTER the bump, each mark updates ITS stored pending row of the Film this batch bumps, matched on request id, attempt, target, planned revision and marker generation
 for(const mark of marks)statements.push(...fenced.appliedTail({requestId:mark.requestId,attempt:mark.attempt,target,now:mark.now}));
 return statements;
}

// The fenced commit of one planned admission. `marks` are the two owned receipts (one per verified identity). Throws the typed errors of the fenced writer; a lost fence, revision or assertion is retryable and rolled back whole.
// The WHOLE proof is validated HERE, at the write boundary, whoever built the plan: it is normalized through `verifiedPair` (kind, digest, ids, source code) and only the normalized proof is used for the digest and every statement.
export async function commitUnifiedAdmission(env,{plan,proof,at,requestId,marks,evidence,authority=null}={}){
 const checked=verifiedPair(proof);
 if(!checked.ok)throw invalidBecause(checked.reason);
 const normalized=checked.proof;
 const fault=await evidenceFault(normalized,evidence);
 if(fault)throw invalidBecause(fault);
 const digest=await unifiedDigest({plan,proof:normalized});
 const gate=fenced.bindLetterboxdFence(env,assertWritable(await readAuthority(env)));
 const admission=authority||await readAdmissionAuthority(env);
 if(admissionRoute(admission)!=='d1')throw admissionClosedError(admission.mode);
 const condition=d1BatchCondition(admission);
 const entities=[{kind:'film',id:plan.id,expected:plan.revision}];
 const statements=[...fenced.head(gate,entities),...unifiedStatements({plan,proof:normalized,at,requestId,admissionCondition:condition,marks,evidence,digest})];
 // AIR-808 S3.5: the search index unit rides before the revision bump; both receipt tails stay AFTER it (the position of the bump is found, never assumed). `null` while the dark gate is closed.
 // the original title only FILLS a missing one (`COALESCE(film.original_title,excluded.original_title)`), the alias is the short code this batch writes
 const index=await planFilmSearchIndexUnit(env,{id:plan.id,assertSql:fenced.assertSql,pending:{originalTitle:normalized.title,aliases:[normalized.sourceCode],keepOriginalTitle:true}});
 await fenced.commit(env,gate,statements,entities,[],placeIndex(statements,index));
 return {id:plan.id,revision:plan.revision+1,minted:plan.outcome==='mint',added:[...plan.add]};
}

const result=(outcome,extra={})=>({outcome,terminal:!(outcome==='wait'||outcome==='redirect'||outcome==='source_unavailable'||outcome==='deferred'||outcome==='unknown'||outcome==='failed'),...extra});
const NON_COMMIT=new Set(['conflict','refused','redirect']);
const INTENTIONAL_RELEASE='admission_released';
// What a run returns to give its receipt up on purpose: the receipt protocol abandons it by a fenced transition and verifies it by readback (canonical-receipts finishAttempt); the coordinator never writes a receipt itself.
export const RELEASE=Object.freeze({released:true,errorClass:INTENTIONAL_RELEASE});
export const releasedOk=outcome=>outcome?.state==='abandoned'&&(outcome.errorClass??outcome.receipt?.errorClass)===INTENTIONAL_RELEASE;

// ONE reservation under a key, with the whole operation-key protocol (reconcile, validate, reserve against the observed history). `validate` settles an applied receipt of the key against CURRENT state.
// `build` runs after the history is clear and returns {target, expectedRevision, digest, run(ctx)} to reserve, or {result} to answer without a write.
async function underKey(env,{operationKey,clock,policy,witness,build}){
 return runOperationKey(env,{origin:UNIFIED_ADMISSION_ORIGIN,operationKey,now:clock,policy},{
  witness,
  decide:async ctx=>{
   const spec=await build(ctx);
   if(spec.result)return {kind:'none',result:spec.result};
   return {kind:'reserve',request:{operation:FILM_ADMISSION_OPERATION,target:spec.target,expectedRevision:spec.expectedRevision,digest:spec.digest,source:spec.digest},
    write:{atomic:true,run:spec.run,readback:spec.readback||(async()=>null),revalidate:async()=>'stale'}};
  },
 });
}

// An applied receipt of ONE key is history, not completion of the pair. It settles the key only while the CURRENT full-pair read says the requested pair is COMPLETE: both claims trusted on one owner, the admission row, an eligible
// proof in the ledger (and, for a fresh check, its exact proposition recorded), no veto and no refusal: the same authoritative plan the commit would make. Anything less leaves it `historical`, and the key protocol then
// reserves a NEW attempt to attach the missing facts. `pair` is `{tmdb,lid,evidence?}`, or `{}` for a hold that does not know the pair (it never settles: only a full pair does).
const settledWitness=(env,pair)=>async()=>{
 if(!pair.lid)return null;
 const plan=await planUnifiedAdmission(env,pair);
 // ADR 0252 decision 3: the full-pair read is the authority (once). Not `present`: every applied receipt is historical and none is read. `present` with Film F: the newest applied receipt whose target is F or a Film
 // that redirects to F witnesses it (the old per-receipt check, `plan.id===currentTarget.id`, is this filter).
 return plan.outcome==='present'?filmWitnessSpecs(env,plan.id):null;
};

export const unifiedDigest=({plan,proof})=>digestOf({operation:FILM_ADMISSION_OPERATION,unified:true,content:{tmdb:proof.tmdb,...(identityScheme(proof.scheme)==='tmdb_tv'?{scheme:'tmdb_tv'}:{}),lid:proof.lid,kind:proof.kind,proof:proof.proofDigest,sourceCode:proof.sourceCode,title:proof.title,year:proof.year,target:plan.id}});

// The admission of a VERIFIED PAIR: reserve `admission:lid:<lid>`, nest `admission:tmdb:<n>` (ascending order, no hold-and-wait), commit once with both receipts in the tail. -> a typed result; never throws a per-Film refusal.
//   input: {pair (verifiedPair input), evidence (the page check's planIdentityEvidence plan, REQUIRED), now?, policy?}
async function admitPair(env,input,state){
 const checked=verifiedPair(input.pair);
 if(!checked.ok){const error=failed('admission_not_verified');error.reason=checked.reason;throw error;}
 const proof=checked.proof;
 // the evidence is validated against THIS proof before any read of a Film or any reservation: a mismatching or forged envelope is a refusal, never converted
 const fault=await evidenceFault(proof,input.evidence);
 if(fault){const error=failed('admission_not_verified');error.reason=fault;throw error;}
 const clock=clockOf(input.now),policy=input.policy||RETRY_POLICY;
 const [lidKey,tmdbKey]=[keyOfScheme('lid',proof.lid),keyOfScheme(identityScheme(proof.scheme),proof.tmdb)];
 // ascending acquisition: the lower key is the outer reservation, the higher the inner one
 const [lowKey,highKey]=[lidKey,tmdbKey].sort();
 const authority=state.authority;
 // ONE completion check everywhere: claims, admission row, an eligible proof, and this check's exact proposition recorded (a fresh check on an owned Film is an evidence-only attach, never present)
 const pairOf={tmdb:proof.tmdb,lid:proof.lid,scheme:proof.scheme,evidence:input.evidence};
 let outcome=null;
 Object.assign(state.trace,{stage:STAGES.initialPlan,role:null,scheme:null});
 const plan=await planUnifiedAdmission(env,pairOf);
 if(NON_COMMIT.has(plan.outcome))return result(plan.outcome,{reason:plan.reason??null,id:plan.id??null,detail:plan.detail??null});
 if(plan.outcome==='present')return result('present',{id:plan.id});
 const digest=await unifiedDigest({plan,proof});
 const target={kind:'film',id:plan.id};
 const inner=ctx1=>async ctx2=>{
  // both receipts are owned and pending: re-plan against current state (a Film that now exists becomes an attach), then ONE batch with both tails
  Object.assign(state.trace,{stage:STAGES.freshPlan,role:null,scheme:null});
  const fresh=await planUnifiedAdmission(env,pairOf);
  if(NON_COMMIT.has(fresh.outcome)||fresh.outcome==='present'||fresh.id!==plan.id||fresh.revision!==ctx2.currentRevision){
   outcome=fresh.id!==plan.id&&!NON_COMMIT.has(fresh.outcome)&&fresh.outcome!=='present'?result('deferred',{reason:'target_moved',id:fresh.id}):NON_COMMIT.has(fresh.outcome)?result(fresh.outcome,{reason:fresh.reason??null,id:fresh.id??null}):fresh.outcome==='present'?result('present',{id:fresh.id}):result('deferred',{reason:'revision_moved',id:plan.id});
   return RELEASE;
  }
  const now=clock();
  const marks=[{requestId:ctx1.requestId,attempt:ctx1.attempt,now,operationKey:lowKey},{requestId:ctx2.requestId,attempt:ctx2.attempt,now,operationKey:highKey}];
  // AIR-826: the typed code (`film_person_unavailable` wraps any unclassified D1 failure) hides the D1 message that explains it, and the receipt keeps only the class: log the bounded cause once, never an id.
  state.trace.stage=STAGES.commit;
  let committed;
  try{committed=await commitUnifiedAdmission(env,{plan:fresh,proof,at:now,requestId:ctx2.requestId,marks,evidence:input.evidence,authority});}
  catch(error){
   stageLog('film_admission_commit_failed',{code:inSet(ERROR_CODES,error?.code),temporary:error?.temporary===true,causeClass:causeClassOf(error?.cause?.message??error?.message)});
   throw error;
  }
  state.trace.stage=STAGES.receipt;
  outcome=result(committed.minted?'admitted':'attached',{id:committed.id,added:committed.added,requestIds:[ctx1.requestId,ctx2.requestId]});
  return {revision:committed.revision};
 };
 let nested=null;
 // the outer key
 Object.assign(state.trace,{stage:STAGES.reserveFirst,role:'first',scheme:schemeOfKey(lowKey)});
 const ran=await underKey(env,{operationKey:lowKey,clock,policy,witness:settledWitness(env,pairOf),build:async()=>({
  target,expectedRevision:plan.revision,digest,
  run:async ctx1=>{
   // the inner key, nested while the outer attempt is live
   Object.assign(state.trace,{stage:STAGES.reserveSecond,role:'second',scheme:schemeOfKey(highKey)});
   nested=await underKey(env,{operationKey:highKey,clock,policy,witness:settledWitness(env,pairOf),build:async()=>({
    target,expectedRevision:plan.revision,digest,run:inner(ctx1)})});
   if(!outcome){
    // the inner key was live elsewhere, settled or contended: this attempt writes nothing and RELEASES the lower key (nonblocking)
    outcome=nested.status==='wait'?result('wait',{reason:nested.reason??'in_flight',dueAt:nested.dueAt??null,key:highKey}):nested.status==='settled'?result('present',{id:nested.currentTarget?.id??null}):result('deferred',{reason:'contended'});
    return RELEASE;
   }
   return outcome.outcome==='admitted'||outcome.outcome==='attached'?{released:false}:RELEASE;
  },
 })});
 if(outcome){
  // an outcome that gave its reservations up is clean only when both releases were verified by readback; otherwise it is `unknown` and the caller keeps the pair
  const gaveUp=outcome.outcome!=='admitted'&&outcome.outcome!=='attached';
  if(gaveUp&&((nested?.status==='reserved'&&!releasedOk(nested.outcome))||(ran.status==='reserved'&&!releasedOk(ran.outcome))))return result('unknown',{reason:'release_uncertain'});
  return outcome;
 }
 if(ran.status==='wait')return result('wait',{reason:ran.reason??'in_flight',dueAt:ran.dueAt??null,key:lowKey});
 if(ran.status==='settled')return result('present',{id:ran.currentTarget?.id??null});
 if(ran.status==='reserved'){
  const o=ran.outcome||{};
  if(o.state==='unknown')return result('unknown',{requestId:ran.requestId,errorClass:o.errorClass??null});
  if(o.state==='failed'||(o.state==='abandoned'&&!releasedOk(o)))return result('failed',{requestId:ran.requestId,errorClass:o.errorClass??o.receipt?.errorClass??null});
 }
 return result('deferred',{reason:'contended'});
}

// Pure. A TMDB-only plan matches this proof: mint names the minting spelling and the one tmdb claim; a title fill attaches to the owner that already holds it and adds nothing.
function bindTmdbPlan(plan,proof){
 const bad=reason=>{throw invalidBecause(reason);};
 if(!plan||(plan.outcome!=='mint'&&plan.outcome!=='attach')||plan.lid||!plan.holders||!Array.isArray(plan.chains)||!Array.isArray(plan.add)||!Number.isInteger(plan.revision))bad('plan_shape');
 if(plan.tmdb!==proof.tmdb)bad('plan_proof_mismatch');
 const held=!!plan.holders.tmdb;
 const expected=held?[]:['tmdb'];
 if(plan.add.length!==expected.length||!expected.every(scheme=>plan.add.includes(scheme)))bad('plan_add_mismatch');
 if(plan.outcome==='mint'){
  if(plan.id!==mintId(proof.tmdb)||held||plan.exists||plan.chains.length)bad('plan_mint_mismatch');
 }else{
  if(!plan.exists||!held||typeof plan.id!=='string')bad('plan_attach_mismatch');
  const next=new Map(plan.chains.map(([from,to])=>[from,to]));
  let current=plan.holders.tmdb;
  for(let hop=0;current!==plan.id&&next.has(current)&&hop<=REDIRECT_HOPS;hop++)current=next.get(current);
  if(current!==plan.id)bad('plan_holder_not_the_owner');
 }
}

// The reservation digest of a TMDB-only admission. A pair digest never equals it (proof class, no lid), and a later pair attachment is not settled by it.
export const tmdbAdmissionDigest=({plan,proof})=>digestOf({operation:FILM_ADMISSION_OPERATION,unified:true,proofClass:'tmdb_movie',content:{tmdb:proof.tmdb,kind:proof.kind,proof:proof.proofDigest,source:proof.source,canonicalIdentity:proof.canonicalIdentity,generation:proof.generation,observationKey:proof.observationKey,title:proof.title,target:plan.id}});

const tmdbProvenance=proof=>stable({source:proof.source,verified:true,adr:proof.source==='discovery'?'0256':proof.source==='collections_import'?'0321':proof.source==='owner_manual'?'0337':'0275',...(proof.source==='owner_manual'?{commandKey:proof.commandKey,manifestDigest:proof.manifestDigest,documentDigest:proof.documentDigest}:{}),...(proof.source==='collections_import'?{importKey:proof.importKey,itemKey:proof.itemKey}:{}),proofKind:proof.kind,proofDigest:proof.proofDigest,scheme:'tmdb',generation:proof.generation,canonicalIdentity:proof.canonicalIdentity,observationKey:proof.observationKey});

// Pure. The statements of ONE TMDB-only batch: the Film, the trusted tmdb claim, the proof digest, the single owned mark and the applied tail. Nothing about Letterboxd
// (no claim, no alias, no admission row, no page-check evidence, no ledger veto). The committed Discovery admission row is re-asserted, including the exact payload the
// proof was derived from, so a moved generation or a same-generation payload change writes nothing. The payload is a fence, not a stored document.
export function tmdbOnlyStatements({plan,proof,at,requestId,admissionCondition,marks,digest}){
 bindTmdbPlan(plan,proof);
 // ADR 0337 decision 5: an owner command creates Films only, it never writes on a Film that exists
 if(proof.source==='owner_manual'&&plan.outcome!=='mint')throw invalidBecause('owner_creates_only');
 const stored=proof.source==='discovery';
 if(stored&&(typeof proof.payloadJson!=='string'||!proof.payloadJson))throw invalidBecause('source_payload_missing');
 if(typeof digest!=='string'||!HEX64.test(digest))throw invalidBecause('digest_or_evidence_missing');
 const key=keyOfScheme('tmdb',proof.tmdb);
 if(!Array.isArray(marks)||marks.length!==1||marks[0]?.operationKey!==key)throw invalidBecause('marks_are_not_the_required_pair');
 const mark=marks[0];
 if(!mark||typeof mark.requestId!=='string'||!mark.requestId||!Number.isInteger(mark.attempt)||mark.attempt<1||typeof mark.now!=='string'||!mark.now||mark.requestId!==requestId)throw invalidBecause('mark_shape');
 const A=fenced.assertSql;
 const id=plan.id,t=plan.tmdb;
 const target={kind:'film',id};
 const statements=[];
 statements.push(authorityAssertion(A,admissionCondition));
 statements.push([A(plan.outcome==='mint'?'NOT EXISTS (SELECT 1 FROM film WHERE id=?)':'EXISTS (SELECT 1 FROM film WHERE id=?)'),[id]]);
 statements.push([A('NOT EXISTS (SELECT 1 FROM film_redirect WHERE from_id=?)'),[id]]);
 for(const [from,to] of plan.chains)statements.push([A('EXISTS (SELECT 1 FROM film_redirect WHERE from_id=? AND to_film_id=?)'),[from,to]]);
 const holder=plan.holders.tmdb??null;
 statements.push([A('NOT EXISTS (SELECT 1 FROM film_external_id WHERE scheme=? AND value=? AND NOT (film_id IS ? AND trusted=1 AND conflicting=0))'),['tmdb',t,holder]]);
 statements.push([A('(SELECT COUNT(*) FROM film_external_id WHERE scheme=? AND value=?)=?'),['tmdb',t,holder?1:0]]);
 statements.push([A('NOT EXISTS (SELECT 1 FROM film_external_id WHERE film_id=? AND scheme=? AND value<>? AND trusted=1 AND conflicting=0)'),[id,'tmdb',t]]);
 statements.push([A('NOT EXISTS (SELECT 1 FROM film_external_id WHERE film_id=? AND scheme=? AND NOT (trusted=1 AND conflicting=0))'),[id,'tmdb']]);
 statements.push([A('COALESCE((SELECT canonical_identity FROM film WHERE id=?),?)=?'),[id,'tmdb:'+t,'tmdb:'+t]]);
 statements.push([A(RETIRED_GUARD),[t,t]]);
 // ADR 0321 decision 6: the import item of a Collections proof is still open when the batch runs
 if(proof.source==='collections_import')statements.push([A('EXISTS ('+COLLECTIONS_ITEM_SQL+')'),[proof.importKey,proof.sourceKey,proof.itemKey,proof.tmdb]]);
 if(stored)statements.push([A("EXISTS (SELECT 1 FROM discovery_admission WHERE media_kind='movie' AND tmdb_id=? AND state='current' AND canonical_identity=? AND generation=? AND observation_key IS ? AND payload_json=?)"),[t,proof.canonicalIdentity,proof.generation,proof.observationKey,proof.payloadJson]]);
 const owned=ownedAttemptCondition({origin:UNIFIED_ADMISSION_ORIGIN,operationKey:key,requestId:mark.requestId,attempt:mark.attempt});
 statements.push([A(owned.sql),owned.params]);
 statements.push([A("EXISTS (SELECT 1 FROM canonical_write_receipt WHERE request_id=? AND origin=? AND operation_key=? AND operation=? AND content_digest=? AND target_kind='film' AND target_id=? AND planned_revision=?)"),[mark.requestId,UNIFIED_ADMISSION_ORIGIN,key,FILM_ADMISSION_OPERATION,digest,id,plan.revision]]);
 statements.push(filmUpsertStatement(id,'tmdb:'+t,proof.title,at));
 if(plan.outcome==='attach'&&proof.title)statements.push(["UPDATE film SET original_title=? WHERE id=? AND (original_title IS NULL OR TRIM(original_title)='')",[proof.title,id]]);
 if(plan.add.includes('tmdb'))statements.push(claimInsertStatement(id,'tmdb',t,tmdbProvenance(proof)));
 statements.push([A('EXISTS (SELECT 1 FROM film_external_id WHERE film_id=? AND scheme=? AND value=? AND trusted=1 AND conflicting=0)'),[id,'tmdb',t]]);
 if(proof.title)statements.push([A('EXISTS (SELECT 1 FROM film WHERE id=? AND original_title=?)'),[id,proof.title]]);
 if(plan.add.includes('tmdb'))statements.push([A("EXISTS (SELECT 1 FROM film_external_id WHERE film_id=? AND scheme=? AND value=? AND json_extract(provenance_json,'$.source')=? AND json_extract(provenance_json,'$.proofDigest')=? AND json_extract(provenance_json,'$.scheme')=?)"),[id,'tmdb',t,proof.source,proof.proofDigest,'tmdb']]);
 statements.push([fenced.BUMP,['film',id,at]]);
 statements.push(...fenced.appliedTail({requestId:mark.requestId,attempt:mark.attempt,target,now:mark.now}));
 return statements;
}

async function storedTitleBlank(env,id){
 const row=await one(database(env),'SELECT original_title FROM film WHERE id=?',[id]);
 return !(typeof row?.original_title==='string'&&row.original_title.trim());
}

// A present TMDB plan whose stored title is blank and whose proof carries a title is a title fill, not a completed admission (the producer's blank-title write).
async function tmdbTitleFill(env,plan,proof){
 return proof.source!=='owner_manual'&&plan?.outcome==='present'&&!!proof.title&&await storedTitleBlank(env,plan.id);
}

// Reads that are issued in the same turn travel as ONE D1 batch, so planning N Films costs the round trips of planning one, and every rule stays written once, per Film. Request-scoped: one instance per call.
// A batch that fails is repeated statement by statement, so each caller receives its own answer or its own error. Writes do not go through the queue.
function batchedReads(env){
 const db=database(env);
 if(!db||typeof db.batch!=='function')return env;
 let queue=[];
 const flush=async()=>{
  const sent=queue;queue=[];
  const alone=item=>item.statement().all().then(item.resolve,item.reject);
  if(sent.length===1)return alone(sent[0]);
  let answers=null;
  try{answers=await db.batch(sent.map(item=>item.statement()));}catch{/* each statement reports for itself */}
  if(!Array.isArray(answers)||answers.length!==sent.length||answers.some(answer=>!answer||answer.success===false||!Array.isArray(answer.results)))return Promise.all(sent.map(alone));
  sent.forEach((item,index)=>item.resolve(answers[index]));
 };
 const read=statement=>new Promise((resolve,reject)=>{if(!queue.length)setTimeout(flush,0);queue.push({statement,resolve,reject});});
 const wrap=statement=>({raw:statement,all:()=>read(statement),first:async()=>(await read(statement)).results[0]??null,run:()=>statement().run()});
 const wrapped={[Symbol.for('iptv.d1.binding')]:db[Symbol.for('iptv.d1.binding')]??db,
  prepare:sql=>({...wrap(()=>db.prepare(sql)),bind:(...params)=>wrap(()=>db.prepare(sql).bind(...params))}),
  batch:list=>db.batch(list.map(item=>item.raw?item.raw():item))};
 return {...env,DB:wrapped};
}

// How many Films one commit batch carries. A batch is one transaction: a refusal rolls all of them back and each is then committed alone.
export const TMDB_CHUNK=5;

// The reads of ONE TMDB-only admission before its write. -> {result} (nothing to write) | {write:{...}}
// The caller's proof is accepted only when it equals the proof derived from the current stored row. A completed claim of that proof is `present` and writes nothing. A proof that does not match the row is
// refused, and a stored claim is not rewritten. A single-key receipt does not settle a later pair: the pair witness still requires the lid, the admission row and the evidence.
async function prepareTmdbOnly(env,input,trace){
 const refuse=reason=>{const error=failed('admission_not_verified');error.reason=reason;throw error;};
 const named=typeof input.tmdb==='number'?String(input.tmdb):input.tmdb;
 const checked=await verifiedTmdbMovie(input.proof);
 if(!checked.ok)refuse(checked.reason);
 // The Diary and owner proofs have no stored row: the verified TMDB document they bind is their authority.
 // A Collections proof stands only while the import item committed before it is still open (ADR 0321 decision 6).
 const listed=async()=>await one(database(env),COLLECTIONS_ITEM_SQL,[checked.proof.importKey,checked.proof.sourceKey,checked.proof.itemKey,checked.proof.tmdb])?{ok:true,proof:checked.proof}:{ok:false,reason:'source_unavailable'};
 const stored=await(['letterboxd_diary','owner_manual'].includes(checked.proof.source)?{ok:true,proof:checked.proof}:checked.proof.source==='collections_import'?listed():authoritativeTmdbMovie(env,checked.proof.tmdb));
 if(!stored.ok)refuse(stored.reason);
 if(['proofDigest','title','generation','observationKey','canonicalIdentity'].some(field=>stored.proof[field]!==checked.proof[field]))refuse('proof_not_authoritative');
 const proof=stored.proof;
 if(named!==proof.tmdb)refuse('acquired_proof_tmdb_mismatch');
 const clock=clockOf(input.now),policy=input.policy||RETRY_POLICY;
 const key=keyOfScheme('tmdb',proof.tmdb);
 Object.assign(trace,{stage:STAGES.initialPlan,role:null,scheme:null});
 const plan=await planUnifiedAdmission(env,{tmdb:proof.tmdb});
 if(NON_COMMIT.has(plan.outcome))return {result:result(plan.outcome,{reason:plan.reason??null,id:plan.id??null,detail:plan.detail??null})};
 const fill=await tmdbTitleFill(env,plan,proof);
 if(plan.outcome==='present'&&!fill)return {result:result('present',{id:plan.id})};
 if(plan.outcome!=='mint'&&!fill)return {result:result('deferred',{reason:'contended',id:plan.id??null})};
 const writing=fill?{...plan,outcome:'attach',add:[],exists:true}:plan;
 const digest=await tmdbAdmissionDigest({plan:writing,proof});
 Object.assign(trace,{stage:STAGES.reserveFirst,role:'first',scheme:'tmdb'});
 // the operation-key protocol: a live attempt is `wait`, a stale one is abandoned, an applied one settles only the CURRENT complete claim
 const history=await reconcileOperationKey(env,{origin:UNIFIED_ADMISSION_ORIGIN,operationKey:key,now:clock},{witness:async()=>{
  const current=await planUnifiedAdmission(env,{tmdb:proof.tmdb});
  if(current.outcome!=='present'||await tmdbTitleFill(env,current,proof))return null;
  return filmWitnessSpecs(env,current.id);
 }});
 if(history.status==='wait')return {result:result('wait',{reason:history.reason??'in_flight',dueAt:history.dueAt??null,key})};
 if(history.status==='settled')return {result:result('present',{id:history.currentTarget?.id??plan.id})};
 const requestId=await keyedRequestIdOf({origin:UNIFIED_ADMISSION_ORIGIN,operation:FILM_ADMISSION_OPERATION,operationKey:key,ordinal:history.ordinal,source:digest});
 const index=await planFilmSearchIndexUnit(env,{id:writing.id,assertSql:fenced.assertSql,pending:{originalTitle:proof.title,aliases:[],keepOriginalTitle:true}});
 return {write:{plan:writing,proof,digest,key,requestId,index,policy,clock,fingerprint:history.fingerprint}};
}

// ONE fenced batch for the reserved Films: per Film every assertion, write, revision bump and applied tail of its own receipt. Each Film is written whole or not at all.
async function commitTmdbChunk(env,gate,condition,writes){
 const entities=writes.map(({plan})=>({kind:'film',id:plan.id,expected:plan.revision}));
 const head=fenced.head(gate,entities);
 const statements=[...head];
 for(const {plan,proof,digest,key,requestId,index,at} of writes){
  const own=tmdbOnlyStatements({plan,proof,at,requestId,admissionCondition:condition,marks:[{requestId,attempt:1,now:at,operationKey:key}],digest});
  if(own.length+head.length>fenced.MUTATION_STATEMENT_CAP)throw failed('film_person_bounded');
  if(index){const [position,list]=placeIndex(own,index).insert[0];own.splice(position,0,...list);}
  statements.push(...own);
 }
 await fenced.commit(env,gate,statements,entities,[],[],statements.length);
}

// The direct TMDB-first admission of MANY verified movies (ADR 0256 decision 4: one key `admission:tmdb:<n>` each, no hold and no acquire); a single admission is a list of one. All Films are planned together,
// then TMDB_CHUNK at a time: one batch reserves their receipts, one batch commits them. A refused batch writes nothing of the chunk: its receipts are settled as a failed attempt and each Film is planned again and
// committed alone, so a refusal is one Film's only. A lost reply is systemic, as for one Film: the next call finds what landed `present`.
// `entries[i]` receives {value} or {error} (a Film's own failure); a systemic failure is thrown and leaves the later entries empty. Past `deadline` (epoch ms) no further chunk starts.
async function runTmdbOnly(env,inputs,authority,entries,traces,{deadline=null}={}){
 const reads=batchedReads(env);
 const items=inputs.map((input,index)=>({input,index,refused:0,lost:0,alone:false}));
 const settle=(item,value)=>{entries[item.index]={value};};
 const refusalOf=error=>error?.code==='admission_not_verified'?result('refused',{reason:error.reason??'not_verified'}):error?.code==='identity_collision'?result('conflict',{reason:'identity_collision'}):error?.code==='film_person_redirect'?result('redirect',{}):null;
 const fail=(item,error)=>{
  const refusal=refusalOf(error);
  if(refusal)return settle(item,refusal);
  if(SYSTEMIC.has(String(error?.code)))throw error;
  entries[item.index]={error};
 };
 const late=()=>Number.isFinite(deadline)&&Date.now()>=deadline;
 const movedMarker=async()=>{const now=await readAdmissionAuthority(env);return now.mode!==authority.mode||now.generation!==authority.generation;};
 for(let pending=items;pending.length&&!late();pending=items.filter(item=>!entries[item.index])){
  // the same movie twice in one list: the later one reads after the earlier one wrote
  const taken=new Set(),turn=pending.filter(item=>{const id=String(item.input.tmdb);if(taken.has(id))return false;taken.add(id);return true;});
  const prepared=await Promise.allSettled(turn.map(item=>prepareTmdbOnly(reads,item.input,traces[item.index])));
  const ready=[];
  for(const [at,item] of turn.entries()){
   const outcome=prepared[at];
   if(outcome.status==='rejected')fail(item,outcome.reason);
   else if(outcome.value.result)settle(item,outcome.value.result);
   else ready.push({item,write:outcome.value.write});
  }
  for(let start=0;start<ready.length&&!late();){
   const chunk=ready.slice(start,start+(ready[start].item.alone?1:TMDB_CHUNK));
   start+=chunk.length;
   const single=chunk.length===1?chunk[0].item:null;
   const gate=fenced.bindLetterboxdFence(env,assertWritable(await readAuthority(env)));
   const writes=chunk.map(({write})=>({...write,at:write.clock()}));
   try{
    await reserveKeyedReceipts(env,{gate,policy:writes[0].policy,items:writes.map(write=>({operationKey:write.key,history:write.fingerprint,now:write.at,request:{requestId:write.requestId,operation:FILM_ADMISSION_OPERATION,origin:UNIFIED_ADMISSION_ORIGIN,target:{kind:'film',id:write.plan.id},digest:write.digest,expectedRevision:write.plan.revision}}))});
   }catch(error){
    // another attempt moved or holds a key: nothing of the chunk was reserved
    if(error?.code!=='operation_key_moved'&&error?.code!=='operation_key_in_flight'){if(single){fail(single,error);continue;}throw error;}
    if(single&&++single.lost>=OPERATION_KEY_ROUNDS)settle(single,result('deferred',{reason:'contended'}));
    for(const {item} of chunk)item.alone=true;
    continue;
   }
   for(const {item} of chunk)Object.assign(traces[item.index],{stage:STAGES.commit,role:null,scheme:null});
   try{await commitTmdbChunk(env,gate,d1BatchCondition(authority),writes);}
   catch(error){
    stageLog('film_admission_commit_failed',{code:inSet(ERROR_CODES,error?.code),temporary:error?.temporary===true,causeClass:causeClassOf(error?.cause?.message??error?.message)});
    for(const write of writes)await markFailedAttempt(env,{gate,requestId:write.requestId,attempt:1,error,clock:write.clock,policy:write.policy});
    if(error?.code==='film_person_precondition'||error?.code==='film_person_revision_conflict'){
     // a moved admission marker or generation is systemic: the attempt's pin is never refreshed under it
     if(await movedMarker())throw failed('film_person_generation_moved');
     if(single&&++single.refused>=ROUNDS)settle(single,result('deferred',{reason:error.code}));
    }else if(single||SYSTEMIC.has(String(error?.code))){fail(chunk[0].item,error);continue;}
    for(const {item} of chunk)item.alone=true;
    continue;
   }
   chunk.forEach(({item},n)=>{const {plan,requestId}=writes[n];settle(item,result(plan.outcome==='mint'?'admitted':'attached',{id:plan.id,added:[...plan.add],requestIds:[requestId]}));});
  }
 }
}

const logOutcome=(value,trace)=>{if(value.outcome!=='admitted'&&value.outcome!=='attached'&&value.outcome!=='present')stageLog('film_admission_outcome',{outcome:inSet(OUTCOME_CODES,value.outcome),reason:value.reason==null?null:inSet(REASON_CODES,value.reason),errorClass:value.errorClass==null?null:inSet(ERROR_CODES,value.errorClass),...stageFields(trace),envelopeKept:false});};

// The bulk entry. inputs: [{tmdb, proof, now?, policy?}]. -> {results:[{index, ...outcome}], stopped:null|{index, code}}. One Film's refusal or failure is its own result; a systemic failure stops the pass
// (Films without a result were not written by it). A Film not started before `deadline` has no result.
export async function admitTmdbMany(env,inputs,options={}){
 if(!Array.isArray(inputs))throw failed('film_person_invalid');
 const authority=await readAdmissionAuthority(env);
 if(admissionRoute(authority)!=='d1')throw admissionClosedError(authority.mode);
 const entries=new Array(inputs.length),traces=inputs.map(()=>({stage:STAGES.authority,role:null,scheme:null}));
 let stopped=null;
 try{await runTmdbOnly(env,inputs,authority,entries,traces,options);}
 catch(error){
  const index=inputs.findIndex((input,at)=>!entries[at]);
  stageLog('film_admission_stage_failed',{...stageFields(traces[index]),code:inSet(ERROR_CODES,error?.code),temporary:error?.temporary===true});
  stopped={index,code:String(error?.code||'unclassified')};
 }
 const results=[];
 for(const [index,entry] of entries.entries()){
  if(!entry)continue;
  const value=entry.value??result('failed',{errorClass:String(entry.error?.code||'unclassified')});
  logOutcome(value,traces[index]);
  results.push({index,...value});
 }
 return {results,stopped};
}

// The hold of a first-known identity. LID-first (only the lid is known) and TMDB-first (only the movie id is known) are symmetric: the attempt reserves the key of what it knows, runs the caller's BOUNDED `acquire` to learn the other
// identity and its evidence, keeps the acquired answer (`state.acquired`, BEFORE any release) and gives the hold up. ADR 0241 decision 7 keeps the held lower key when the same target and digest can be reused; here they cannot: a receipt's
// target and content digest are immutable and the pair's Film and digest exist only after `acquire`, so the hold is RELEASED and the pair is reserved anew (lid then tmdb). That is a concrete exception with a gap in protection: between the
// release and the re-reservation another source can reserve the key and run its own `acquire`; the commit stays safe (every assertion runs in SQL) but that duplicate upstream work is not prevented. The acquired pair is never acquired twice
// by one call: a wait or a replan reuses it, and it is handed back (`pendingPair`/`pendingEvidence`) on every outcome and failure that did not commit. A release that readback cannot confirm is `unknown`, never a clean wait.
// `acquire` is `async (ctx) => {ok:true, pair:{...verifiedPair input}, evidence} | {ok:false, reason}`; it makes no call here and none is made by this module (the former reverse adapter was retired by AIR-959, ADR 0256 decision 6). No identity is invented.
async function admitHeldFirst(env,input,state){
 const hasLid=input.lid!==undefined&&input.lid!==null,hasTmdb=input.tmdb!==undefined&&input.tmdb!==null;
 if(hasLid===hasTmdb||typeof input.acquire!=='function')throw failed('film_person_invalid');
 const clock=clockOf(input.now),policy=input.policy||RETRY_POLICY;
 let key,target,revision,holdOf;
 Object.assign(state.trace,{stage:STAGES.initialPlan,role:null,scheme:null});
 if(hasTmdb){
  const t=typeof input.tmdb==='number'?String(input.tmdb):input.tmdb;
  if(typeof t!=='string'||!TMDB.test(t))throw failed('film_person_invalid');
  const plan0=await planUnifiedAdmission(env,{tmdb:t});
  if(NON_COMMIT.has(plan0.outcome))return result(plan0.outcome,{reason:plan0.reason??null,id:plan0.id??null});
  // An owner that already holds the lid answers from D1 ONLY when the full pair is COMPLETE (claims, admission row, eligible proof, no veto): no avoidable upstream work (decision 7), but never present on claims alone
  if(plan0.heldLid){
   const full=await planUnifiedAdmission(env,{tmdb:t,lid:plan0.heldLid});
   if(full.outcome==='present')return result('present',{id:full.id,fromD1:true});
   if(NON_COMMIT.has(full.outcome))return result(full.outcome,{reason:full.reason??null,id:full.id??null});
  }
  key=keyOfScheme('tmdb',t);target={kind:'film',id:plan0.id};revision=plan0.revision;
  holdOf=got=>{const p=got.pair;const named=typeof p?.tmdb==='number'?String(p.tmdb):p?.tmdb;return named===t?null:'acquired_proof_tmdb_mismatch';};
 }else{
  const l=input.lid;
  if(typeof l!=='string'||!LID.test(l))throw failed('film_person_invalid');
  const hold=await planLidHold(env,l);
  if(hold.result)return hold.result;
  key=keyOfScheme('lid',l);target={kind:'film',id:hold.id};revision=hold.revision;
  holdOf=got=>got.pair?.lid===l?null:'acquired_proof_lid_mismatch';
 }
 const digest=await digestOf({operation:FILM_ADMISSION_OPERATION,unified:true,phase:'hold',key,target:target.id});
 let outcome=null;
 Object.assign(state.trace,{stage:STAGES.reserveFirst,role:'first',scheme:schemeOfKey(key)});
 const ran=await underKey(env,{operationKey:key,clock,policy,witness:settledWitness(env,{}),build:async()=>({
  target,expectedRevision:revision,digest,
  run:async ctx=>{
   state.trace.stage=STAGES.acquire;
   // an `acquire` that throws gives the hold up through the protocol's own failure path; nothing was acquired. It receives the hold's own attempt context ({requestId, attempt}) so a typed refusal (S3c) can be bound to THIS attempt (AIR-824)
   const got=await input.acquire(ctx);
   if(!got||got.ok!==true)outcome=result('source_unavailable',{reason:got?.reason??'source_unavailable',detail:got??null});
   else{
    // the acquired answer must name what was asked: a contradictory proof field is refused, never replaced. A valid answer is RETAINED before the release is attempted
    const mismatch=holdOf(got);
    if(mismatch)outcome=result('refused',{reason:mismatch});
    else state.acquired={pair:got.pair,evidence:got.evidence??input.evidence??null};
   }
   return RELEASE;
  },
 })});
 // the hold ends here whatever the answer; a release that readback did not confirm is never proceeded past, and the retained pair is handed back by the caller
 if(ran.status==='reserved'&&!releasedOk(ran.outcome)&&(outcome||state.acquired))return result('unknown',{reason:'release_uncertain',...(outcome?.detail!==undefined?{detail:outcome.detail}:{})});
 if(outcome)return outcome;
 if(ran.status==='wait')return result('wait',{reason:ran.reason??'in_flight',dueAt:ran.dueAt??null,key});
 if(ran.status==='settled')return result('present',{id:ran.currentTarget?.id??null});
 if(!state.acquired){
  if(ran.status==='reserved'){const o=ran.outcome||{};return result(o.state==='unknown'?'unknown':'failed',{requestId:ran.requestId,errorClass:o.errorClass??null});}
  return result('deferred',{reason:'contended'});
 }
 return {...(await admitPair(env,{...input,pair:state.acquired.pair,evidence:state.acquired.evidence},state)),upgraded:true};
}

// Read-only. The hold target of a LID-first attempt: the Film that already owns the lid (through redirects), else the lid-only spelling that is reserved but never written. A lid whose owner already holds a movie id plans the full pair.
async function planLidHold(env,lid){
 const db=database(env);
 if(!db)throw failed('film_person_unavailable');
 if(await hasLidAdmissionTable(db)&&await one(db,'SELECT film_id FROM film_lid_admission WHERE lid=?',[lid]))return {result:result('conflict',{reason:'lid_only_present'})};
 const rows=await many(db,"SELECT film_id,trusted,conflicting FROM film_external_id WHERE scheme='letterboxd' AND value=?",[lid]);
 if(!rows.length)return {id:'film:lb:'+lid,revision:0};
 const trusted=rows.filter(own);
 if(trusted.length!==1||rows.length!==1)return {result:result('conflict',{reason:'claim_held_untrusted_or_conflicting',scheme:'letterboxd'})};
 let followed;
 try{followed=await redirectChain(db,trusted[0].film_id);}catch(error){if(error?.code==='film_person_redirect')return {result:result('redirect',{})};throw error;}
 if(!await one(db,'SELECT 1 AS hit FROM film WHERE id=?',[followed.id]))return {result:result('conflict',{reason:'redirect_survivor_missing',id:followed.id})};
 const heldTmdb=(await many(db,"SELECT value,trusted,conflicting FROM film_external_id WHERE film_id=? AND scheme='tmdb'",[followed.id])).filter(own)[0]?.value??null;
 if(heldTmdb){
  const full=await planUnifiedAdmission(env,{tmdb:heldTmdb,lid});
  if(full.outcome==='present')return {result:result('present',{id:full.id,fromD1:true})};
  if(NON_COMMIT.has(full.outcome))return {result:result(full.outcome,{reason:full.reason??null,id:full.id??null})};
 }
 const heldTv=(await many(db,"SELECT value,trusted,conflicting FROM film_external_id WHERE film_id=? AND scheme='tmdb_tv'",[followed.id])).filter(own)[0]?.value??null;
 if(heldTv){
  const full=await planUnifiedAdmission(env,{tmdb:heldTv,lid,scheme:'tmdb_tv'});
  if(full.outcome==='present')return {result:result('present',{id:full.id,fromD1:true,scheme:'tmdb_tv',tmdb:heldTv})};
  if(NON_COMMIT.has(full.outcome))return {result:result(full.outcome,{reason:full.reason??null,id:full.id??null,scheme:'tmdb_tv'})};
 }
 return {id:followed.id,revision:Number((await one(db,"SELECT revision FROM canonical_revision WHERE kind='film' AND id=?",[followed.id]))?.revision??0)};
}

// The coordinator entry. input: EITHER {pair, evidence} (both identities verified, with the page check's evidence: a caller's reusable envelope, or an upgrade), OR {tmdb, acquire} (TMDB-first), OR {lid, acquire} (LID-first). `now`, `policy` as for the receipts.
// -> {outcome:'admitted'|'attached'|'present'|'conflict'|'refused'|'wait'|'redirect'|'source_unavailable'|'deferred'|'unknown'|'failed'|'history_exhausted', terminal, ...}. A per-Film refusal is an outcome; the
// marker, the fence and the database are thrown (SYSTEMIC) and stop a pass. A lost race re-reads and re-plans in a NEW reservation, at most ROUNDS times, WITHOUT acquiring again. Any outcome (and any thrown failure) that did not
// commit hands the acquired pair back as `pendingPair` and its evidence as `pendingEvidence`, the caller-owned envelope to resubmit as {pair, evidence}: nothing is queued here. `present` means COMPLETE (claims, admission row,
// an eligible proof and this check's evidence recorded); an owned Film with the claims but no such proof is an evidence-only attach.
export async function admitUnified(env,input={}){
 const trace={stage:STAGES.authority,role:null,scheme:null};
 try{return await admitUnifiedRun(env,input,trace);}
 catch(error){
  stageLog('film_admission_stage_failed',{...stageFields(trace),code:inSet(ERROR_CODES,error?.code),temporary:error?.temporary===true});
  throw error;
 }
}
async function admitUnifiedRun(env,input,trace){
 const authority=await readAdmissionAuthority(env);
 if(admissionRoute(authority)!=='d1')throw admissionClosedError(authority.mode);
 const state={authority,acquired:null,trace};
 let last=null;
 const envelope=()=>state.acquired||(input.pair?{pair:input.pair,evidence:input.evidence??null}:null);
 const handoff=value=>{
  const kept=envelope();
  // nothing is owed after a commit or a COMPLETE relation (`present`): the envelope is handed back only when the work did not finish
  if(value.outcome!=='admitted'&&value.outcome!=='attached'&&value.outcome!=='present')stageLog('film_admission_outcome',{outcome:inSet(OUTCOME_CODES,value.outcome),reason:value.reason==null?null:inSet(REASON_CODES,value.reason),errorClass:value.errorClass==null?null:inSet(ERROR_CODES,value.errorClass),...stageFields(trace),envelopeKept:!!kept});
  return kept&&value.outcome!=='admitted'&&value.outcome!=='attached'&&value.outcome!=='present'?{...value,pendingPair:kept.pair,pendingEvidence:kept.evidence}:value;
 };
 for(let round=0;round<ROUNDS;round++){
  const work=state.acquired?{...input,pair:state.acquired.pair,evidence:state.acquired.evidence}:input;
  try{
   const tmdbDirect=!work.pair&&work.proof&&work.acquire===undefined&&(work.lid===undefined||work.lid===null)&&(work.tmdb!==undefined&&work.tmdb!==null);
   if(tmdbDirect){
    // the single admission is the bulk one over a list of one; it re-plans by itself
    const entries=[];
    await runTmdbOnly(env,[work],state.authority,entries,[trace]);
    if(entries[0].error)throw entries[0].error;
    return handoff(entries[0].value);
   }
   last=work.pair?await admitPair(env,work,state):await admitHeldFirst(env,work,state);
  }catch(error){
   if(error?.code==='film_person_precondition'||error?.code==='film_person_revision_conflict'){
    // a moved admission marker or generation is systemic: the attempt's pin is never refreshed under it
    const now=await readAdmissionAuthority(env);
    if(now.mode!==state.authority.mode||now.generation!==state.authority.generation)throw withPending(failed('film_person_generation_moved'),envelope());
    last=result('deferred',{reason:error.code});continue;
   }
   if(error?.code==='admission_not_verified')return handoff(result('refused',{reason:error.reason??'not_verified'}));
   if(error?.code==='identity_collision')return handoff(result('conflict',{reason:'identity_collision'}));
   if(error?.code==='film_person_redirect')return handoff(result('redirect',{}));
   throw withPending(error,envelope());
  }
  // a Film or revision that moved between the plan and the reservation is re-read and re-planned in a NEW reservation
  if(last.outcome==='deferred'&&(last.reason==='target_moved'||last.reason==='revision_moved'))continue;
  return handoff(last);
 }
 return handoff(last||result('deferred',{reason:'contended'}));
}
// A thrown failure keeps the caller's envelope: the acquired pair of the current failed item is not lost with the exception.
function withPending(error,kept){
 if(error&&typeof error==='object'&&kept){error.pendingPair=kept.pair;error.pendingEvidence=kept.evidence;}
 return error;
}

// A sent-import handoff an acquire adapter attached to its error (retry state of an import that may have been sent); kept like pendingPair, never invented here.
function sentHandoff(error){
 if(!error||typeof error!=='object'||error.importSent!==true)return {};
 return {importSent:true,...(error.priorImport?{priorImport:error.priorImport}:{})};
}

// A pass over independent items, in order: one Film's typed refusal never blocks the others (ADR 0228, AIR-711); a systemic failure (the marker, the fence, the database) stops the pass and is reported with the current item's
// retained pair, every later item untouched. There is no fixed item count: the number of items per call belongs to the caller's own execution budget (a demonstrated platform limit is a product decision for the adopting slice),
// not to this helper. -> {results:[{index, ...outcome}], stopped:null|{index, code, pendingPair?, pendingEvidence?}}
export async function admitUnifiedEach(env,items,options={}){
 if(!Array.isArray(items))throw failed('film_person_invalid');
 const results=[];
 for(let index=0;index<items.length;index++){
  try{results.push({index,...await admitUnified(env,{...options,...items[index]})});}
  catch(error){
   const code=String(error?.code||'unclassified');
   if(SYSTEMIC.has(code))return {results,stopped:{index,code,...(error.pendingPair?{pendingPair:error.pendingPair,pendingEvidence:error.pendingEvidence??null}:{}),...sentHandoff(error)}};
   results.push({index,...result('failed',{errorClass:code}),...(error?.pendingPair?{pendingPair:error.pendingPair,pendingEvidence:error.pendingEvidence??null}:{}),...sentHandoff(error)});
  }
 }
 return {results,stopped:null};
}
