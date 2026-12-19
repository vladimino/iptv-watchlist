// AIR-663 / ADR 0218 decision 3 and stage 4 (D1, Accepted). The SEPARATE, bounded reconciler of a stale effective Film localization row: a Film whose stored `localization` row is no
// longer the output of the existing resolver, with NO new source observation (a historical applied source receipt, an owner-only change in owner_review_entry, a legacy row).
// The MUTATION paths are DORMANT, like the other canonical writers: importing this module runs nothing and no Worker route, cron tick or Workflow calls them. The bundle reaches ONLY the READ-ONLY
// `diagnoseLocalizationCohort` (AIR-683, `film_localization_diagnose`) and, for the one-off AIR-664 operation (`src/film-localization-repair.js`, `film_localization_repair`), the exact-intent
// `readReconcileIntent`, `recoverLocalizationReconcile`, `resumeLocalizationReconcile` and `restoreLocalizationReconcile`; since AIR-877 the S4 backfill operator
// (`src/film-search-backfill.js`, `film_search_backfill`) additionally reaches the replanning `applyLocalizationReconcile` pass, the parity report and the recovery/restore entries, behind its
// confirmGo-and-pins gate. They reach the database only when an explicit caller invokes them under its own owner GO, and only after assertWritable (marker d1/open).
// - Same resolver, same precedence: the output is projectionOf() of the projection writer (resolveLocalization unchanged: owner > reviewed > automatic, fixed source order, then the newer
//   observation, then the source name; the strong() guard and its SQL WHERE). No new source row is written except the lossless legacy candidate the projection writer already preserves.
// - Same two fences: the Film revision CAS and the owner-review token (marker generation, every consumed owner row, the redirect closure), re-proved INSIDE the batch.
// - Its own receipts: kind `film_localization_reconcile`, origin `localization_reconciler`, a FRESH request id per run and Film. It never replays, settles or reuses a historical
//   `localization_source` or `film_localization_projection` receipt (those stay terminal / settle under their own rules; equal content proves no causality).
// - Bounded: a per-run Films-examined limit (a keyset page of RAW Film ids, so the scan is bounded by the limit whatever the candidates) and a per-run write cap, one fenced batch per Film.
//   A dry run is read only: no receipt, no statement, no write.
// - INTENT (the pre-image contract). A receipt stores no payload, so the exact immutable per-Film intent is the pre-image: {id, runId, requestId, digest, at, plannedRevision, postRevision,
//   inputs, preImage, postImage}. An apply REQUIRES a durable `checkpoint` port from its caller and fails closed: `checkpoint.record(intent)` must resolve BEFORE the write is permitted (a throw
//   writes nothing), and `checkpoint.settle(intent, result)` is called after the write with the outcome (`applied`, `not_applied` or `unknown`). Every exit of a pass returns what it did
//   (written intents, uncertain intents, the failed Film, the resume cursor); nothing is lost to a later failure. The caller (AIR-664) chooses the storage; this module owns the contract.
//   An intent is immutable: the digest binds the full pre-image and post-image, the resolver inputs, the stable write time `at` and the planned revision, and the writer re-checks all of
//   them inside the batch. A reply lost after the commit is recovered from the recorded intent against the applied receipt and the revision (recoverLocalizationReconcile), never from a replan.
// - Restore applies an intent only after it is bound to its own applied receipt (same request id, digest, target and applied revision), the marker is open and the owner-review domain is
//   D1-authoritative, and only while the Film is at exactly postRevision with the row still equal to postImage; otherwise it refuses and writes nothing (`localization_restore_moved`).
//   It is not a general mutation API: a fabricated or incomplete token is refused before any receipt is reserved. The alternative is a forward correction through this same reconciler.
// Person localization is out of scope (unchanged). No table, index or column changes.
// AIR-876 / ADR 0243 decision 3 (§8/§10, slice S3b): the index-only reconcile outcome and the full index parity report, on the SAME intent/receipt/checkpoint/recovery contracts.
// While the 0060 tables are absent this module is byte-for-byte the AIR-663 reconciler above: no index read, no
// index statement, intents stay version 1. With both tables present (the static AIR-808 dark gate was retired by AIR-877 stage 1: index maintenance is unconditional), the expected index unit of a Film (the shared planner of src/film-search-index-unit.js over the
// authoritative title resolution, never the stored projection alone) is compared exactly (term rows and sort row, extra rows included) with the stored unit: a healthy projection with a
// missing, stale or extra term/sort is planned and applied as its own fenced outcome, and a held projection (owner conflict, protected row, owner projection without input, unpreservable
// legacy candidate) is repaired index-only where the authority resolution still determines the expected unit — the conflicting owner values are never indexed as a title and never elected.
// `noop` then means projection AND index both match. Such intents are version 2 (the index pre/post-image joins the digest); version 1 intents keep their exact digest, request id and
// paths, so AIR-663/AIR-664 artifacts stay resumable and restorable. `diagnoseFilmSearchParity` is the read-only, resumable, counted full-catalog comparison (`zeroDifferences` only on a
// complete, pin-stable walk with no stale, unavailable or orphan range). Still dormant in the Worker until the S4 operator is called under its own GO: no route, cron or Workflow calls the new entries, and nothing here activates maintenance.
// The candidate census (`diagnoseFilmRussianFirstCensus`) is the same read-only walk: per Film it compares the current-policy unit, the candidate unit and the stored projection/index, and reports counts and ids only. The Worker still calls only `diagnoseLocalizationCohort`; MCP tools stay on the active policy.
import {assertWritable,database,failed,many,one,readAuthority,readBatch,readWriterGate} from './film-person-authority.js';
import {fenced,MUTATION_STATEMENT_CAP} from './canonical-mutations.js';
import {canonicalJson,defineOperation,digestOf,readReceipt,receiptedWrite,requestIdOf} from './canonical-receipts.js';
import {ACTIVE_FILM_TITLE_POLICY,FILM_TITLE_POLICY,FILM_TITLE_POLICY_RUSSIAN_FIRST,filmTitlePolicyId,filmTitlePolicyOfIdentity,filmTitleResolverIdentity} from './film-title-policy.js';
import {declaredLanguage} from './localization-resolution.js';
import {PROJECTION_RESOLVER,PROJECTION_UPSERT,legacyCandidate,ownerTokenStatements,projectionInputs,projectionOf,readOwnerReviewToken} from './film-localization-projection.js';
import {LOCALIZATION_ROW,readLocalizationSnapshot} from './canonical-film-writers.js';
import {planFilmSearchIndexUnit} from './film-search-index-unit.js';
import {FILM_ALIAS_SQL,filmSearchIndexSchemaState,filmSearchIndexSchemaStateOnce} from './film-search-index-writer.js';
import {planFilmSearchReplace} from './domain/film-search-index.js';

export const RECONCILE_OPERATION='film_localization_reconcile';
export const RECONCILE_ORIGIN='localization_reconciler';
// Films EXAMINED per run (each costs one snapshot read of 9 statements and the owner-review token reads) and Films WRITTEN per run (one fenced batch each). Both are hard caps.
export const RECONCILE_EXAMINE_DEFAULT=20;
export const RECONCILE_EXAMINE_MAX=50;
export const RECONCILE_WRITE_DEFAULT=10;
export const RECONCILE_WRITE_MAX=25;
export const RECONCILE_SOURCE_CHANGED='producer_source_changed';
export const RECONCILE_HELD='localization_reconcile_held';
export const RECONCILE_INTENT_REQUIRED='reconcile_intent_required';
// AIR-876 review fix: a version 1 intent (which binds no index image) must never mutate a title-bearing row while index maintenance is
// active and the tables are present — that would be a bypass writer. The apply refuses with this code (a definite not-applied: the
// caller replans a version 2 intent); the restore refuses before any receipt is reserved. Tables absent keeps the exact
// legacy behaviour, and an already-applied v1 receipt still replays/recoveries idempotently (no run happens then).
export const INTENT_V1_SUPERSEDED='localization_intent_superseded';
export const RESTORE_V1_INDEX_UNPROVEN='localization_restore_index_unproven';
// AIR-935 stage 3 (S3a): a recorded intent is actionable only under the title policy it was planned under. Commit, resume and restore of an intent of ANOTHER known policy than the running one write nothing and
// reserve no receipt (typed, `not_applied`/refused): the recorded history stays readable and the Film is re-planned under the running policy by a fresh intent, never replayed. An intent whose receipt is already
// APPLIED is a historical effect: replaying it stays the idempotent receipt-only replay it always was. A legacy intent with no resolver identity is fixed-order by definition; an unknown identity is left to the existing `localization_invalid`.
export const INTENT_POLICY_SUPERSEDED='localization_policy_superseded';
export const RESTORE_POLICY_INCOMPATIBLE='localization_restore_policy_incompatible';
export const RESTORE_MOVED='localization_restore_moved';
export const RESTORE_UNBOUND='localization_restore_unbound';
export const CHECKPOINT_FAILED='localization_checkpoint_failed';
const COLUMNS=['status','source','source_version','provenance_json','value','authority','last_error','failure_reason','retry_at','attempts','next_action','updated_at'];
const DIM_PARAMS=['dimension',...COLUMNS];
const ROW=LOCALIZATION_ROW;
const DIGEST=/^[0-9a-f]{64}$/;
const ISO=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const plain=value=>!!value&&typeof value==='object'&&!Array.isArray(value);
const own=(value,key)=>Object.prototype.hasOwnProperty.call(value,key);
const clockOf=now=>typeof now==='function'?now:()=>now||new Date().toISOString();
const mark=(ctx,clock)=>({requestId:ctx.requestId,attempt:ctx.attempt,now:clock(),target:ctx.target});
const imageOf=row=>row?Object.fromEntries(COLUMNS.map(name=>[name,row[name]??null])):null;
const imageOfParams=params=>Object.fromEntries(COLUMNS.map(name=>[name,params[DIM_PARAMS.indexOf(name)+1]??null]));
const sameImage=(a,b)=>canonicalJson(a??null)===canonicalJson(b??null);
// A complete, strictly shaped row image: every column present (null allowed), no other key. `null` itself is NOT an image here: callers say explicitly when an absent row is meant.
function completeImage(value){
 if(!plain(value))throw failed('film_person_invalid');
 const keys=Object.keys(value);
 if(keys.length!==COLUMNS.length||!COLUMNS.every(name=>own(value,name)))throw failed('film_person_invalid');
 for(const name of COLUMNS){const item=value[name];if(item!==null&&typeof item!=='string'&&!(typeof item==='number'&&Number.isFinite(item)))throw failed('film_person_invalid');}
 if(typeof value.status!=='string'||!value.status||typeof value.updated_at!=='string'||!value.updated_at)throw failed('film_person_invalid');
 return imageOf(value);
}
// A SQL boolean over film_dimension of ONE Film's localization row equal, column for column, to `image` (null-safe). `image === null` means the row is absent.
function imageCondition(image){
 if(image===null)return {sql:"NOT EXISTS (SELECT 1 FROM film_dimension WHERE film_id=? AND dimension='localization')",params:id=>[id]};
 return {sql:"EXISTS (SELECT 1 FROM film_dimension WHERE film_id=? AND dimension='localization' AND "+COLUMNS.map(name=>name+' IS ?').join(' AND ')+')',params:id=>[id,...COLUMNS.map(name=>image[name]??null)]};
}
const assertImage=(image,id)=>{const condition=imageCondition(image);return [fenced.assertSql(condition.sql),condition.params(id)];};

// AIR-876 (S3b): the exact image of one Film's derived index unit, the form an intent binds and a readback proves: every term row
// ({kind, term, nameId, srcMask}) in a canonical order, plus the sort row ({sortKey, unnamed}) or null when no sort row is stored.
// Equality is over the WHOLE unit: a missing row, a stale row and an EXTRA row are all a difference.
const INDEX_TERM_KINDS=new Set(['name','gram','token']);
const byTerm=(a,b)=>a.kind<b.kind?-1:a.kind>b.kind?1:a.term<b.term?-1:a.term>b.term?1:(a.nameId-b.nameId)||(a.srcMask-b.srcMask);
function canonicalIndexImage(terms,sort){
 return {terms:terms.map(item=>({kind:item.kind,term:item.term,nameId:item.nameId,srcMask:item.srcMask})).sort(byTerm),sort:sort?{sortKey:sort.sortKey,unnamed:sort.unnamed}:null};
}
export function indexImageFromRows(rows){
 const terms=rows.terms.map(item=>({kind:item.kind,term:item.term,nameId:Number(item.nameId),srcMask:Number(item.srcMask)}));
 return canonicalIndexImage(terms,rows.sort?{sortKey:rows.sort.sortKey,unnamed:Number(rows.sort.unnamed)}:null);
}
const storedIndexImage=(termRows,sortRow)=>canonicalIndexImage(termRows.map(row=>({kind:row.kind,term:row.term,nameId:Number(row.name_id),srcMask:Number(row.src_mask)})),sortRow?{sortKey:sortRow.sort_key??'',unnamed:Number(sortRow.unnamed)}:null);
export const sameFilmSearchIndexImage=(a,b)=>canonicalJson(a??null)===canonicalJson(b??null);
// A complete, strictly shaped index image, canonicalized (sorted terms, no duplicates): the intent validation form. Null is not an image.
function completeIndexImage(value){
 if(!plain(value))throw failed('film_person_invalid');
 const keys=Object.keys(value);
 if(keys.length!==2||!own(value,'terms')||!own(value,'sort')||!Array.isArray(value.terms))throw failed('film_person_invalid');
 const seen=new Set();
 for(const item of value.terms){
  if(!plain(item)||Object.keys(item).length!==4||!own(item,'kind')||!own(item,'term')||!own(item,'nameId')||!own(item,'srcMask'))throw failed('film_person_invalid');
  if(!INDEX_TERM_KINDS.has(item.kind)||typeof item.term!=='string'||!item.term||!Number.isInteger(item.nameId)||item.nameId<0||!Number.isInteger(item.srcMask)||item.srcMask<1||item.srcMask>7)throw failed('film_person_invalid');
  const key=item.kind+'\u0000'+item.term+'\u0000'+item.nameId;
  if(seen.has(key))throw failed('film_person_invalid');
  seen.add(key);
 }
 let sort=null;
 if(value.sort!==null){
  if(!plain(value.sort)||Object.keys(value.sort).length!==2||!own(value.sort,'sortKey')||!own(value.sort,'unnamed'))throw failed('film_person_invalid');
  if(typeof value.sort.sortKey!=='string'||(value.sort.unnamed!==0&&value.sort.unnamed!==1)||(value.sort.unnamed===1&&value.sort.sortKey!=='')||(value.sort.unnamed===0&&value.sort.sortKey===''))throw failed('film_person_invalid');
  sort={sortKey:value.sort.sortKey,unnamed:value.sort.unnamed};
 }
 return canonicalIndexImage(value.terms,sort);
}
// Read only. The stored index unit of one Film (terms and sort row together).
async function readIndexImage(env,id){
 const db=database(env);
 if(!db)throw failed('film_person_unavailable');
 try{
  const [terms,sort]=await Promise.all([many(db,'SELECT kind,term,name_id,src_mask FROM film_search_term WHERE film_id=? ORDER BY kind,term,name_id',[id]),one(db,'SELECT sort_key,unnamed FROM film_search_sort WHERE film_id=?',[id])]);
  return storedIndexImage(terms,sort);
 }catch(error){if(error?.code)throw error;throw failed('film_person_unavailable',error);}
}
// The in-batch exact assertion of a stored index image: the term count, every expected term row present (with the count that makes
// presence prove there is no EXTRA row, the primary key forbidding duplicates), and the sort row. The term set binds as JSON text in
// chunks of at most about 40 KB (the classification fence's packing), so a unit with many aliases stays inside the statement limits.
const INDEX_ASSERT_CHUNK_BYTES=40000,INDEX_ASSERT_SQL="NOT EXISTS (SELECT 1 FROM json_each(?) e WHERE NOT EXISTS (SELECT 1 FROM film_search_term s WHERE s.film_id=? AND s.kind=json_extract(e.value,'$.kind') AND s.term=json_extract(e.value,'$.term') AND s.name_id=json_extract(e.value,'$.nameId') AND s.src_mask=json_extract(e.value,'$.srcMask')))";
function assertIndexImage(image,id){
 const out=[];
 out.push([fenced.assertSql('(SELECT COUNT(*) FROM film_search_term WHERE film_id=?)=?'),[id,image.terms.length]]);
 const encoder=new TextEncoder();
 let part=[],size=2;
 const emit=()=>{if(part.length)out.push([fenced.assertSql(INDEX_ASSERT_SQL),[JSON.stringify(part),id]]);part=[];size=2;};
 for(const term of image.terms){
  const bytes=encoder.encode(JSON.stringify(term)).length+1;
  if(part.length&&size+bytes>INDEX_ASSERT_CHUNK_BYTES)emit();
  part.push(term);size+=bytes;
 }
 emit();
 out.push(image.sort?[fenced.assertSql('EXISTS (SELECT 1 FROM film_search_sort WHERE film_id=? AND sort_key=? AND unnamed=?)'),[id,image.sort.sortKey,image.sort.unnamed]]:[fenced.assertSql('NOT EXISTS (SELECT 1 FROM film_search_sort WHERE film_id=?)'),[id]]);
 return out;
}
// The unit replacement that puts an exact image back (a restore): the shared builder's own statement shapes, with the sort insert
// dropped (builder position 2) when the image has no sort row.
function indexReplaceStatements(image,id){
 const rows={filmId:id,terms:image.terms.map(item=>({kind:item.kind,term:item.term,filmId:id,nameId:item.nameId,srcMask:item.srcMask})),sort:image.sort?{filmId:id,sortKey:image.sort.sortKey,unnamed:image.sort.unnamed}:{filmId:id,sortKey:'',unnamed:1}};
 const plan=planFilmSearchReplace(rows).map(item=>[item.sql,item.params]);
 return image.sort?plan:plan.filter((_,position)=>position!==2);
}
// The localization rows a projection write adds, overlaid on the stored rows for the index unit planned in the same batch (the
// projection writer's own overlay shape): the preserved legacy source, when lossless, and the dimension row being written.
function indexOverlay(snapshot,plan){
 if(plan.state!=='write')return null;
 const legacy=legacyCandidate(snapshot,new Set());
 const sources=legacy?.lossless?[{source:legacy.source,value:legacy.value,sourceVersion:legacy.sourceVersion,provenanceJson:legacy.provenance,observedAt:legacy.observedAt}]:[];
 return {sources,dimension:ROW.row(plan.params)};
}
// Read only. The index assessment of one Film against its projection plan: null while the index
// tables are absent (the legacy reconciler), else the shared unit planner's expected unit against the stored unit. A partial schema
// and an unavailable owner proof keep their typed refusals; nothing is read as a lower tier.
async function readIndexAssessment(env,id,{snapshot,token,plan,policy=ACTIVE_FILM_TITLE_POLICY}){
 const db=database(env);
 if(!db)throw failed('film_person_unavailable');
 // One schema statement, then ONE batch round trip for the stored alias rows and both stored index tables of this Film (AIR-877 S4: the localization dimension, the source rows and the original
 // title the unit planner needs were already read by the snapshot of this same unit and are handed over as `facts`, never read twice; nothing is carried to another unit).
 let state;
 try{state=await filmSearchIndexSchemaStateOnce(db);}catch(error){throw failed('film_person_unavailable',error);}
 if(state==='absent')return null;
 if(state!=='present')throw failed('film_search_index_schema_inconsistent');
 // The maintained path never plans from absent source storage: the snapshot's optional-table tolerance belongs to the legacy (index absent) path only, exactly as the planner's own source read refused before.
 if(snapshot.sourcesMissing)throw failed('film_person_unavailable');
 let aliases,terms,sort;
 try{[aliases,terms,sort]=await readBatch(db,[[FILM_ALIAS_SQL,[id],'many'],['SELECT kind,term,name_id,src_mask FROM film_search_term WHERE film_id=? ORDER BY kind,term,name_id',[id],'many'],['SELECT sort_key,unnamed FROM film_search_sort WHERE film_id=?',[id],'one']]);}
 catch(error){if(error?.code)throw error;throw failed('film_person_unavailable',error);}
 const dimension=snapshot.dimensions.localization;
 const facts={originalTitle:snapshot.film?.original_title??null,aliases,dimensions:dimension?[{id,...dimension}]:[],sources:snapshot.sources.map(row=>({id,...row})),storedUnit:{terms,sort:sort?{sortKey:sort.sort_key,unnamed:Number(sort.unnamed)}:null}};
 const unit=await planFilmSearchIndexUnit(env,{id,assertSql:fenced.assertSql,token,localization:indexOverlay(snapshot,plan),facts,schemaState:state,policy});
 if(!unit)return null;
 const stored=storedIndexImage(terms,sort),expected=indexImageFromRows(unit.rows);
 return {state:sameFilmSearchIndexImage(stored,expected)?'exact':'stale',preImage:stored,postImage:expected,tier:unit.tier,statements:unit.statements,rows:unit.rows};
}
// PURE. The combined reconcile classification of one Film: a projection write dominates; an index-only write is due when the
// projection is healthy (noop) or held but the stored unit differs from the authority-derived unit; `noop` only when the projection
// matches AND the index is exact (or not assessed: the legacy absent-schema path).
export function reconcileOutcomeOf(plan,index){
 if(plan.state==='absent')return 'absent';
 if(plan.state==='write')return 'stale';
 if(index?.state==='stale')return 'index_stale';
 if(plan.state==='held')return 'held';
 return 'noop';
}
// The version 1 index gate (AIR-876 review): under active maintenance with both tables present a v1 intent binds no index image, so
// its effect is refused with `refusalCode` before anything is written (the apply: a definite not-applied, replanned as v2; the
// restore: before any receipt is reserved). Tables absent: the legacy path. Partial schema: the typed schema refusal.
async function assertV1IndexGate(env,refusalCode){
 const db=database(env);
 if(!db)throw failed('film_person_unavailable');
 let state;
 try{state=await filmSearchIndexSchemaState(db);}catch(error){throw failed('film_person_unavailable',error);}
 if(state==='inconsistent')throw failed('film_search_index_schema_inconsistent');
 if(state==='present')throw failed(refusalCode);
}

// PURE. The reconciliation decision for ONE Film from its stored rows and the owner-review token (no incoming source). `input.at` is the STABLE write time of the intent: it is the only
// clock the plan reads (the owner-projection fallback, the legacy source row), so the same inputs and `at` always give the same post-write row.
//   absent     no Film row, or a redirect: nothing to reconcile (never created, never repaired through a redirect);
//   noop       the stored row already is the resolver output (or there is nothing to project): no statement, no receipt;
//   held       the output cannot be produced under the strong() guard (conflicting owner values, a protected row of another value, an owner projection whose decision is gone and that has
//              no automatic source to replace it, a legacy candidate that cannot be recorded losslessly): nothing is written, no decision is manufactured;
//   write      the stored row is stale: statements, the pre-image and the intended post-write row.
export function planLocalizationReconcile(snapshot,token,input){
 const id=fenced.filmId(input?.id),at=fenced.text(input.at);
 if(!plain(token)||!Array.isArray(token.values))throw failed('film_person_invalid');
 if(snapshot.redirect||!snapshot.film)return {state:'absent',id,statements:[],changes:[]};
 const projection=projectionOf(snapshot,token,[],at,id,input.policy??ACTIVE_FILM_TITLE_POLICY);
 const preImage=imageOf(snapshot.dimensions.localization);
 const base={id,effective:projection.effective,preImage,statements:[],changes:[]};
 if(projection.kind==='match')return {...base,state:'noop'};
 if(projection.kind==='held')return {...base,state:'held',reason:projection.reason};
 const legacy=legacyCandidate(snapshot,new Set());
 if(legacy&&!legacy.lossless)return {...base,state:'held',reason:'legacy_candidate_not_preservable'};
 const statements=[],changes=[];
 if(legacy){statements.push([ROW.legacySourceInsert,[id,legacy.source,legacy.value,legacy.sourceVersion,legacy.provenance,input.requestId??'reconcile',legacy.observedAt,at]]);changes.push('source:'+legacy.source+':preserved');}
 const postImage=imageOfParams(projection.params);
 statements.push([PROJECTION_UPSERT,projection.params]);changes.push('dimension:localization');
 statements.push(assertImage(postImage,id));
 return {...base,state:'write',statements,changes,postImage,params:projection.params};
}

// AIR-935 P1.2: the POLICY PROOF of one Film, derived from the AUTHORITY (stored sources, owner evidence, aliases) under the named policy, never from a caller-supplied title: the projection plan
// and the index unit are both recomputed under that policy and compared with the stored projection row and the stored term and sort rows. `exact` means projection AND index equal what that policy
// derives; `divergent` names what differs. Read only; the policy is an explicit argument of this offline proof, not a production parameter. A raw unit comparison (`filmSearchIndexReadback`)
// compares rows against a caller-provided title and is NOT this proof.
export async function readFilmSearchPolicyProof(env,id,{titlePolicy=ACTIVE_FILM_TITLE_POLICY,at=new Date().toISOString()}={}){
 const {plan,index}=await readReconcilePlan(env,id,{at,policy:titlePolicy});
 const outcome=reconcileOutcomeOf(plan,index);
 // No index assessment (a pre-0060 schema) is NOT an exact policy proof: the reconciler's legacy noop is a projection-only reading, reported here as `indexless`.
 const state=!index&&outcome==='noop'?'indexless':outcome==='noop'?'exact':outcome==='absent'?'absent':outcome==='held'?'held':'divergent';
 return {policy:filmTitlePolicyId(titlePolicy),outcome,state,projection:plan.state,index:index?.state??null,effective:plan.effective??null};
}

// The content a reconcile receipt binds: the Film, the resolver identity, the normalized resolver inputs (no incoming source), the FULL pre-image and post-write image, the stable write time
// and the planned revision. Any other input, image, time or revision is another digest and request identity: a moved state is replanned as a NEW intent, never replayed under the old one.
// AIR-876: a version 2 intent additionally binds the exact index pre/post-image. Both index fields absent is the version 1 content, byte for byte (existing digests recompute identically).
export function reconcileContent({id,inputs,preImage,postImage,at,plannedRevision,indexPreImage,indexPostImage,policy}={}){
 if(typeof id!=='string'||!id.startsWith('film:')||!plain(inputs)||typeof at!=='string'||!Number.isInteger(plannedRevision))throw failed('film_person_invalid');
 if((indexPreImage===undefined)!==(indexPostImage===undefined))throw failed('film_person_invalid');
 // The policy is the one the normalized inputs bind (`inputs.resolver`): the content and the inputs can never name two policies. An unknown identity is refused.
 // A historical resolver-less input is fixed-order by definition: its digest must not move when the active constant moves.
 const identity=inputs.resolver===undefined?FILM_TITLE_POLICY:filmTitlePolicyOfIdentity(inputs.resolver),bound=policy??identity;
 if(!bound||bound!==identity)throw failed('localization_invalid');
 const content={kind:'film',action:'reconcile',resolver:filmTitleResolverIdentity(bound),inputs,preImage:preImage??null,postImage:postImage??null,at,plannedRevision};
 if(indexPreImage!==undefined){content.indexPreImage=indexPreImage;content.indexPostImage=indexPostImage;}
 return content;
}
export const reconcileDigest=input=>digestOf({operation:RECONCILE_OPERATION,id:input?.id,content:reconcileContent(input)});
// A fresh request id per run, Film, action and digest: the run id is the source event. It never equals a historical receipt's id, so a historical receipt is never replayed through this kind.
export async function reconcileRequestId({runId,action='reconcile',id,digest}){
 if(typeof runId!=='string'||!runId.trim()||runId.length>200||typeof id!=='string'||!DIGEST.test(digest||''))throw failed('film_person_invalid');
 return requestIdOf({origin:RECONCILE_ORIGIN,operation:RECONCILE_OPERATION,source:{runId,action,id,digest}});
}
// The restore receipt digest: the apply intent it undoes (by digest), the pre-image to put back, the image it removes and the exact revision it is bound to.
const restoreDigest=intent=>digestOf({operation:RECONCILE_OPERATION,id:intent.id,content:{kind:'film',action:'restore',applyRequestId:intent.requestId,applyDigest:intent.digest,preImage:intent.preImage,postImage:intent.postImage,postRevision:intent.postRevision,...(intent.version===2?{indexPreImage:intent.indexPreImage,indexPostImage:intent.indexPostImage}:{})}});

// Builds the immutable intent of ONE Film from a plan read at `at`. PURE over its arguments. With an index assessment the intent is
// version 2 and binds the index images (a combined projection+index write, or an index-only write whose projection images are equal);
// without one it is the version 1 intent, unchanged.
async function intentOf({runId,at,revision,inputs,plan,index=null}){
 const withIndex=!!index&&(plan.state==='write'||index.state==='stale');
 const base={id:plan.id,inputs,preImage:plan.preImage,postImage:plan.state==='write'?plan.postImage:plan.preImage,at,plannedRevision:revision,...(withIndex?{indexPreImage:index.preImage,indexPostImage:index.postImage}:{})};
 const digest=await reconcileDigest(base);
 const requestId=await reconcileRequestId({runId,id:plan.id,digest});
 return {version:withIndex?2:1,id:plan.id,runId,requestId,digest,at,plannedRevision:revision,postRevision:revision+1,inputs,preImage:base.preImage,postImage:base.postImage,...(withIndex?{indexPreImage:index.preImage,indexPostImage:index.postImage}:{})};
}
// Validates an intent supplied by a caller (a checkpoint read back, a restore token): strict shape, an EXPLICIT preImage (null or a complete image), a complete postImage, and a digest and
// request id that recompute from the content. A missing field is never read as null; nothing here reads the database. Version 1 is the
// AIR-663 shape exactly. Version 2 (AIR-876) additionally requires both index images; its postImage may be null only when the preImage
// is null too (an index-only intent that creates no projection row), and never a deletion of a stored row.
export async function checkIntent(value){
 if(!plain(value)||(value.version!==1&&value.version!==2)||typeof value.id!=='string'||!/^film:.+/.test(value.id)||typeof value.runId!=='string'||!value.runId.trim()||typeof value.requestId!=='string'||!DIGEST.test(value.digest||''))throw failed('film_person_invalid');
 if(typeof value.at!=='string'||!ISO.test(value.at)||!Number.isInteger(value.plannedRevision)||value.plannedRevision<0||value.postRevision!==value.plannedRevision+1||!plain(value.inputs)||!own(value,'preImage'))throw failed('film_person_invalid');
 const preImage=value.preImage===null?null:completeImage(value.preImage);
 const postImage=value.version===2&&value.postImage===null?null:completeImage(value.postImage);
 if(postImage===null&&preImage!==null)throw failed('film_person_invalid');
 const intent={version:value.version,id:value.id,runId:value.runId,requestId:value.requestId,digest:value.digest,at:value.at,plannedRevision:value.plannedRevision,postRevision:value.postRevision,inputs:value.inputs,preImage,postImage};
 if(value.version===2){
  if(!own(value,'indexPreImage')||!own(value,'indexPostImage'))throw failed('film_person_invalid');
  intent.indexPreImage=completeIndexImage(value.indexPreImage);
  intent.indexPostImage=completeIndexImage(value.indexPostImage);
 }
 const digest=await reconcileDigest(intent);
 if(digest!==intent.digest||await reconcileRequestId({runId:intent.runId,id:intent.id,digest})!==intent.requestId)throw failed('film_person_invalid');
 return intent;
}

// Read only. The plan of ONE Film against D1 NOW: {plan, inputs, token, revision, index}. `at` is the stable time the plan (and a resulting intent) will carry.
// `index` is the index assessment (null while the 0060 tables are absent: the legacy path).
export async function readReconcilePlan(env,id,{at=new Date().toISOString(),requestId,policy=ACTIVE_FILM_TITLE_POLICY}={}){
 const snapshot=await readLocalizationSnapshot(env,id);
 if(snapshot.redirect||!snapshot.film)return {plan:{state:'absent',id,statements:[],changes:[]},inputs:null,revision:snapshot.revision,index:null};
 const token=await readOwnerReviewToken(env,id);
 const plan=planLocalizationReconcile(snapshot,token,{id,at,requestId,policy});
 const index=await readIndexAssessment(env,id,{snapshot,token,plan,policy});
 return {plan,inputs:projectionInputs(snapshot,token,[],policy),token,snapshot,revision:snapshot.revision,index};
}

// Read only. The immutable intent of ONE Film against D1 NOW, or null when nothing is to be written ({plan} says why, together with the
// combined outcome in {outcome}). The apply builds its intents this way. A projection write with the index assessed is a combined
// version 2 intent; a healthy or held projection with a stale index is an index-only version 2 intent.
export async function readReconcileIntent(env,id,{runId,at=new Date().toISOString(),titlePolicy}={}){
 const {plan,inputs,revision,index}=await readReconcilePlan(env,id,{at,policy:titlePolicy});
 const outcome=reconcileOutcomeOf(plan,index);
 if(outcome!=='stale'&&outcome!=='index_stale')return {intent:null,plan,index,outcome};
 return {intent:await intentOf({runId,at,revision,inputs,plan,index}),plan,index,outcome};
}

// The fenced reconcile write of ONE Film FROM ITS INTENT. input: {intent, receiptMark?}. It never trusts a fresh plan over the intent: the stored Film must still be at the intent's planned
// revision, its stored resolver inputs and full pre-image row must equal the intent's, and a plan at the intent's `at` must reproduce the intent's post-write row exactly, otherwise nothing is
// written (`localization_inputs_moved`, `film_person_revision_conflict`). The batch re-asserts the intent's own pre-image, the owner-review token and the revision CAS. A named refusal
// `localization_owner_moved` (the owner token was lost between plan and commit) is retryable by a NEW intent. `held` writes nothing and opens no batch.
// Returns {written, revision, postRevision, preImage, postImage}: the images of the INTENT, which the batch has just proved are the stored ones.
async function writeFilmLocalizationReconcile(env,{intent: given,receiptMark,approvedPins}={}){
 // PRIVATE: reachable only through the checkpointed, receipted path. A call without the receipt mark of its own pending receipt writes nothing.
 if(receiptMark===undefined||receiptMark===null)throw failed('film_person_invalid');
 const intent=await checkIntent(given);
 if(intent.version===1)await assertV1IndexGate(env,INTENT_V1_SUPERSEDED);
 const id=intent.id,expected=intent.plannedRevision;
 const tail=fenced.receiptTail(receiptMark,{kind:'film',id});
 // AIR-664: an operation-scoped `env.gateReuse` (AIR-688) skips the repeated marker reads; the batch still asserts the marker generation (and the approved pins) INSIDE its own transaction.
 const gate=fenced.bindProducerFence(env,assertWritable(await readWriterGate(env)));
 // AIR-664: the pins the operation froze are asserted INSIDE this batch (the marker generation read fresh above proves no approved generation).
 if(approvedPins)fenced.bindApprovedPins(gate,approvedPins);
 const snapshot=await readLocalizationSnapshot(env,id);
 if(snapshot.redirect)throw failed('film_person_redirect');
 if(!snapshot.film)throw failed('film_person_precondition');
 if(snapshot.revision!==expected)throw failed('film_person_revision_conflict');
 const token=await readOwnerReviewToken(env,id);
 const policy=filmTitlePolicyOfIdentity(intent.inputs?.resolver);
 if(!policy)throw failed('localization_invalid');
 if(canonicalJson(projectionInputs(snapshot,token,[],policy))!==canonicalJson(intent.inputs)||!sameImage(imageOf(snapshot.dimensions.localization),intent.preImage))throw failed('localization_inputs_moved');
 const plan=planLocalizationReconcile(snapshot,token,{id,at:intent.at,requestId:intent.requestId,policy});
 // AIR-876: a version 2 intent also re-proves the index: the stored unit must still equal its index pre-image and the unit recomputed
 // from the current authority (with this plan's overlay) its index post-image. A held projection under a version 2 intent is the
 // index-only outcome (the projection images are equal by construction); a version 1 intent keeps the exact legacy held behaviour.
 let index=null;
 if(intent.version===2){
  index=await readIndexAssessment(env,id,{snapshot,token,plan,policy});
  if(!index||!sameFilmSearchIndexImage(index.preImage,intent.indexPreImage)||!sameFilmSearchIndexImage(index.postImage,intent.indexPostImage))throw failed('localization_inputs_moved');
  if(plan.state==='write'&&!sameImage(plan.postImage,intent.postImage))throw failed('localization_inputs_moved');
  if(plan.state!=='write'&&!sameImage(intent.postImage,intent.preImage))throw failed('localization_inputs_moved');
 }else{
  if(plan.state==='held')return {id,revision:snapshot.revision,written:false,held:true,reason:plan.reason,effective:plan.effective};
  if(plan.state!=='write'||!sameImage(plan.postImage,intent.postImage))throw failed('localization_inputs_moved');
 }
 const entities=[{kind:'film',id,expected}];
 const statements=fenced.head(gate,entities);
 statements.push([fenced.assertSql('EXISTS (SELECT 1 FROM film WHERE id=?) AND NOT EXISTS (SELECT 1 FROM film_redirect WHERE from_id=?)'),[id,id]]);
 statements.push(...ownerTokenStatements(token));
 // The pre-image of the INTENT is asserted INSIDE the batch: the row the intent recorded is the row the write replaces.
 statements.push(assertImage(intent.preImage,id));
 statements.push(...plan.statements);
 statements.push([fenced.BUMP,['film',id,intent.at]]);
 if(statements.length>MUTATION_STATEMENT_CAP)throw failed('film_person_bounded');
 // The index unit rides in this same batch before the bump (the S3 writers' placement, outside the legacy statement cap): its exact
 // pre-image is asserted first, the unit replaced, and the exact post-image asserted, all atomically with the receipt tail.
 const indexStatements=intent.version===2?[...assertIndexImage(intent.indexPreImage,id),...index.statements,...assertIndexImage(intent.indexPostImage,id)]:[];
 try{await fenced.commit(env,gate,statements,entities,tail,indexStatements);}
 catch(error){
  if(error?.code==='film_person_precondition'){
   let again=null;
   try{again=await readOwnerReviewToken(env,id);}catch{throw failed('localization_owner_moved',error);}
   if(again.digest!==token.digest)throw failed('localization_owner_moved',error);
  }
  throw error;
 }
 return {id,revision:intent.postRevision,written:true,changes:plan.changes,effective:plan.effective,preImage:intent.preImage,postImage:intent.postImage,postRevision:intent.postRevision,...(intent.version===2?{indexTier:index.tier,indexPreImage:intent.indexPreImage,indexPostImage:intent.indexPostImage}:{})};
}

// The receipt hooks bound to ONE intent (never to a replan): the readback proves nothing from content alone, the revalidation proceeds only while the Film is still exactly where the intent
// planned it (planned revision and pre-image row), and the run is the intent's own fenced write.
function intentHooks(env,intent,clock,approvedPins){
 const state=async()=>{const snapshot=await readLocalizationSnapshot(env,intent.id);const indexImage=intent.version===2?await readIndexImage(env,intent.id):null;return {revision:snapshot.revision,image:imageOf(snapshot.dimensions.localization),indexImage};};
 const indexIs=(now,image)=>intent.version!==2||sameFilmSearchIndexImage(now.indexImage,image);
 return {
  atomic:true,
  readback:async()=>{
   const now=await state();
   // The post-write state without an applied receipt of this request: equal content proves no causality (another writer may have reached it): `needs_review`, never applied.
   if(now.revision===intent.postRevision&&sameImage(now.image,intent.postImage)&&indexIs(now,intent.indexPostImage))return {digest:intent.digest};
   if(now.revision===intent.plannedRevision&&sameImage(now.image,intent.preImage)&&indexIs(now,intent.indexPreImage))return {digest:null,revision:now.revision};
   return {disposition:'abandon',errorClass:RECONCILE_SOURCE_CHANGED};
  },
  revalidate:async()=>{const now=await state();return now.revision===intent.plannedRevision&&sameImage(now.image,intent.preImage)&&indexIs(now,intent.indexPreImage)?'proceed':'stale';},
  run:ctx=>writeFilmLocalizationReconcile(env,{intent,receiptMark:mark(ctx,clock),approvedPins}),
 };
}
// ONE receipted, atomic, fenced write of an intent (a fresh apply or a resume of a recorded one: the same request id never double-writes, an applied receipt returns as applied).
async function writeIntent(env,intent,{clock,policy,approvedPins}){
 return receiptedWrite(env,{requestId:intent.requestId,operation:RECONCILE_OPERATION,origin:RECONCILE_ORIGIN,target:{kind:'film',id:intent.id},expectedRevision:intent.plannedRevision,digest:intent.digest,now:clock,policy,...(approvedPins?{approvedPins}:{})},intentHooks(env,intent,clock,approvedPins));
}
const appliedOf=(outcome,intent)=>outcome?.state==='applied'&&outcome.receipt?.appliedRevision===intent.postRevision&&outcome.receipt?.contentDigest===intent.digest;

// The registry spec of the kind, for reconcileReceipts. A receipt stores no payload and the pre-image lives only in the intent, so the registry can neither re-plan nor replay: an unsettled
// receipt is abandoned (`reconcile_intent_required`; with the atomic tail a non-applied receipt has no committed effect) and the operation settles its intent through
// recoverLocalizationReconcile / resumeLocalizationReconcile.
export function filmLocalizationReconcileOperation(){
 return defineOperation({
  operation:RECONCILE_OPERATION,atomic:true,
  readback:async()=>({disposition:'abandon',errorClass:RECONCILE_INTENT_REQUIRED}),
  replay:async()=>{throw failed('producer_replan_unavailable');},
  revalidate:async()=>'stale',
 });
}

// RECOVERY: settles a recorded intent against the actual applied receipt and the revision, including an unknown outcome (a lost reply). Read only. States:
//   applied      the receipt of this request id is applied at exactly postRevision with the intent's digest: the intent is the pre-image token of an effect that exists;
//   not_applied  no applied receipt and the Film is still at the planned revision with the intent's pre-image row: safe to resume the same intent;
//   unknown      anything else (a post-write row without an applied receipt, a moved Film): never guessed, never written, for review.
// PURE classification of an apply intent against its receipt and the Film (one snapshot): `applied` (the receipt is applied at exactly postRevision), `not_applied` (no applied receipt and the Film is still at
// the planned revision with the pre-image row; `receiptState` and `nextAttemptAt` say whether a receipt of the intent is still NONTERMINAL (pending, failed, unknown — the canonical receipt states): an attempt may then still be in flight or backing off,
// so it is NOT a definite no effect), or `unknown`. Every branch exposes the ACTUAL receipt state and attempt time
// (AIR-877 review): a terminally `abandoned` receipt behind a moved image is distinguishable from a live one.
function applyClass(intent,receipt,snapshot,indexImage=null){
 const image=imageOf(snapshot.dimensions.localization);
 const receiptState=receipt?.state??null,nextAttemptAt=receipt?.nextAttemptAt??null;
 const atIndex=intent.version===2?{indexIsPostImage:snapshot.revision===intent.postRevision&&sameFilmSearchIndexImage(indexImage,intent.indexPostImage),indexIsPreImage:sameFilmSearchIndexImage(indexImage,intent.indexPreImage)}:{};
 if(receipt&&(receipt.operation!==RECONCILE_OPERATION||receipt.origin!==RECONCILE_ORIGIN||receipt.target.kind!=='film'||receipt.target.id!==intent.id||receipt.contentDigest!==intent.digest))return {state:'unknown',reason:'receipt_mismatch',revision:snapshot.revision,receiptState,nextAttemptAt,...atIndex};
 if(receipt?.state==='applied'&&receipt.appliedRevision===intent.postRevision)return {state:'applied',revision:snapshot.revision,receiptState,nextAttemptAt,rowIsPostImage:snapshot.revision===intent.postRevision&&sameImage(image,intent.postImage),...atIndex,intent};
 if(receipt?.state!=='applied'&&snapshot.revision===intent.plannedRevision&&sameImage(image,intent.preImage)&&(intent.version!==2||sameFilmSearchIndexImage(indexImage,intent.indexPreImage)))return {state:'not_applied',revision:snapshot.revision,receiptState,nextAttemptAt,...atIndex};
 return {state:'unknown',reason:receipt?.state==='applied'?'applied_revision_mismatch':'moved',revision:snapshot.revision,receiptState,nextAttemptAt,...atIndex};
}
// RECOVERY: settles a recorded intent against the actual applied receipt and the revision, including an unknown outcome (a lost reply). Read only. States:
//   applied      the receipt of this request id is applied at exactly postRevision with the intent's digest: the intent is the pre-image token of an effect that exists;
//   not_applied  no applied receipt and the Film is still at the planned revision with the intent's pre-image row (see applyClass for a nonterminal receipt: safe to resume the same intent, never a fresh one);
//   unknown      anything else (a post-write row without an applied receipt, a moved Film): never guessed, never written, for review.
export async function recoverLocalizationReconcile(env,{intent: given}={}){
 const intent=await checkIntent(given);
 const receipt=await readReceipt(env,intent.requestId);
 const snapshot=await readLocalizationSnapshot(env,intent.id);
 const indexImage=intent.version===2?await readIndexImage(env,intent.id):null;
 return applyClass(intent,receipt,snapshot,indexImage);
}
// AIR-664 (D1 budget): the CURRENT proof of an applied intent from ONE Film snapshot: the receipt classification and what the resolver reports now (owner precedence and merged ancestors included), so
// the receipt, the revision, the row and the resolver are read once together and not twice.
export async function proveAppliedLocalizationNow(env,{intent: given,at}={}){
 const intent=await checkIntent(given);
 const receipt=await readReceipt(env,intent.requestId);
 const snapshot=await readLocalizationSnapshot(env,intent.id);
 const indexImage=intent.version===2?await readIndexImage(env,intent.id):null;
 const recovery=applyClass(intent,receipt,snapshot,indexImage);
 const index=intent.version===2?{indexIsPostImage:recovery.indexIsPostImage,indexIsPreImage:recovery.indexIsPreImage}:null;
 if(snapshot.redirect||!snapshot.film)return {recovery,resolver:{state:'absent',reason:null},index};
 const token=await readOwnerReviewToken(env,intent.id);
 const plan=planLocalizationReconcile(snapshot,token,{id:intent.id,at,policy:filmTitlePolicyOfIdentity(intent.inputs?.resolver)||undefined});
 return {recovery,resolver:{state:plan.state==='write'?'stale':plan.state==='held'?'held':plan.state==='absent'?'absent':'noop',reason:plan.reason||null},index};
}
// AIR-664 (D1 budget): the apply and the restore classification of one intent from ONE Film snapshot.
export async function proveRecoveryNow(env,{intent: given,runId}={}){
 const intent=await checkIntent(given);
 const {requestId,digest}=await restoreIdentity({intent,runId});
 const applyReceipt=await readReceipt(env,intent.requestId);
 const restoreReceipt=await readReceipt(env,requestId);
 const snapshot=await readLocalizationSnapshot(env,intent.id);
 const indexImage=intent.version===2?await readIndexImage(env,intent.id):null;
 return {apply:applyClass(intent,applyReceipt,snapshot,indexImage),restore:restoreClass(intent,restoreReceipt,snapshot,requestId,digest,indexImage)};
}
// The ONE checkpointed commit of an intent, shared by the apply and the resume: the receipted, atomic, fenced write under the intent's request id, then the durable settlement of the outcome.
// Returns {state:'applied'|'not_applied'|'unknown', errorClass, settleError}. `not_applied` is a definite replan refusal (the batch rolled back whole); anything else that is not an applied
// receipt is `unknown`, never guessed. A failed durable settlement is reported (`settleError`), never swallowed: the caller stops and does not treat the Film as complete.
const REPLAN=new Set(['localization_inputs_moved','localization_owner_moved','film_person_revision_conflict',INTENT_V1_SUPERSEDED,'film_search_index_schema_inconsistent']);
const intentPolicyOf=intent=>intent.inputs?.resolver===undefined?FILM_TITLE_POLICY:filmTitlePolicyOfIdentity(intent.inputs.resolver);
// True when the intent names a KNOWN policy other than the running one (`titlePolicy`, default the active policy).
const policySuperseded=(intent,titlePolicy)=>{const planned=intentPolicyOf(intent);return !!planned&&filmTitlePolicyId(planned)!==filmTitlePolicyId(titlePolicy??ACTIVE_FILM_TITLE_POLICY);};
async function commitIntent(env,port,intent,{clock,policy,approvedPins,titlePolicy}){
 // `ran` / `already` / `waiting` keep what the receipt layer said: a fresh commit by THIS call (ran), the replay of an effect that already existed (already: another caller or an earlier run committed it, so it is NOT this
 // call's write), or nothing ran because the attempt is in flight or backing off (waiting: nonterminal, never a definite no effect).
 let state,errorClass=null,receiptState=null,ran=null,already=false,waiting=false;
 try{
  const prior=policySuperseded(intent,titlePolicy)?await readReceipt(env,intent.requestId):null;
  if(policySuperseded(intent,titlePolicy)&&prior?.state!=='applied'){
   // Nothing is reserved or written: a definite refusal (the intent stays settled `not_applied`; a fresh intent is recorded under the running policy).
   state='not_applied';errorClass=INTENT_POLICY_SUPERSEDED;receiptState=prior?.state??null;
  }else{
  const outcome=await writeIntent(env,intent,{clock,policy,approvedPins});
  if(appliedOf(outcome,intent)){state='applied';ran=outcome.ran!==false;already=outcome.already===true||outcome.ran===false;}
  else{state='unknown';errorClass=outcome?.errorClass||outcome?.reason||outcome?.state||'unclassified';receiptState=outcome?.state??null;waiting=outcome?.ran===false;}
  }
 }catch(error){errorClass=budgetHitOf(error)?'d1_query_budget':error?.code||'unclassified';state=REPLAN.has(errorClass)?'not_applied':'unknown';}
 let settleError=null;
 try{await port.settle(intent,{state,errorClass,receiptState,...(state==='applied'?{revision:intent.postRevision}:{})});}catch(error){settleError=error?.code||'localization_checkpoint_settle_failed';}
 return {state,errorClass,settleError,ran,already,waiting,receiptState};
}
const portOf=checkpoint=>{
 if(!plain(checkpoint)||typeof checkpoint.record!=='function'||typeof checkpoint.settle!=='function')throw failed('film_person_invalid');
 return checkpoint;
};
// Resumes a recorded intent that recovery found `not_applied` (or re-issues an applied one harmlessly). It needs the SAME durable checkpoint port as the apply: the exact intent is recorded
// (idempotently) BEFORE the write is permitted, a refusal writes nothing (`localization_checkpoint_failed`), and the outcome is settled afterwards. The same request id and digest mean a
// committed effect is never written twice. Returns {state, errorClass, settleError, intent}; a lost reply is `unknown` with the intent, recoverable like any other.
export async function resumeLocalizationReconcile(env,{intent: given,checkpoint,now,policy,approvedPins,titlePolicy}={}){
 const port=portOf(checkpoint);
 const intent=await checkIntent(given),clock=clockOf(now);
 try{await port.record(intent);}catch(error){throw failed(CHECKPOINT_FAILED,error);}
 if(approvedPins)fenced.approvedPinsOf(approvedPins);
 return {...await commitIntent(env,port,intent,{clock,policy,approvedPins,titlePolicy}),intent};
}

const clampCap=(value,fallback,max)=>{
 if(value===undefined||value===null)return fallback;
 if(!Number.isInteger(value)||value<1||value>max)throw failed('film_person_invalid');
 return value;
};
const cursorOf=value=>{if(value===undefined||value===null||value==='')return '';if(typeof value!=='string'||!value.startsWith('film:'))throw failed('film_person_invalid');return value;};
// One keyset page of RAW Film ids in id order (limit + 1 to learn whether more follow). The scan is bounded by `limit` whatever the candidates are; classification (candidate or not, redirect,
// owner entries linked to a merged ancestor) is the ancestry-aware reader's job per Film, never an SQL guess here. No new index is needed (the primary key of film).
async function filmPage(env,{after,limit}){
 try{return (await many(database(env),'SELECT id FROM film WHERE id>? ORDER BY id LIMIT ?',[after,limit+1])).map(row=>row.id);}
 catch(error){throw failed('film_person_unavailable',error);}
}

// True when an error (or anything in its cause chain) is the enforcing meter's local budget refusal. Readers wrap storage errors
// with the real cause preserved, so the budget code must be unwrapped, never read as a domain unavailability.
const budgetHitOf=error=>{for(let item=error;item;item=item.cause)if(item?.code==='d1_query_budget')return true;return false;};
// The ONE read-only classification of a Film, shared by the dry run and the diagnosis: {state:'stale'|'index_stale'|'held'|'absent'|'noop'|'unavailable', plan, index, revision, reason, code}.
// `index_stale` (AIR-876) is a healthy or held projection whose stored index unit differs from the authority-derived unit. `unavailable` is an owner-evidence or
// storage failure of THIS Film; any other failure (no code, or an unavailable database) is not a classification and propagates.
async function classifyFilm(env,id,now,policy){
 const clock=clockOf(now);
 try{
  const {plan,revision,index}=await readReconcilePlan(env,id,{at:clock(),policy});
  const state=reconcileOutcomeOf(plan,index);
  if(state==='stale')return {state,plan,index,revision};
  if(state==='index_stale')return {state,plan,index,revision,reason:plan.state==='held'?plan.reason:null};
  if(state==='held')return {state,plan,reason:plan.reason,index};
  if(state==='absent')return {state};
  return {state:'noop',index};
 }catch(error){
  if(budgetHitOf(error))throw error;
  if(!error?.code||error.code==='film_person_unavailable'&&!error.cause)throw error;
  return {state:'unavailable',code:error.code};
 }
}

// DRY RUN: read only. No receipt, no statement, no write; it never reads a state it cannot prove (a Film whose owner evidence is unavailable is `unavailable` with the code). Returns
// {examined, cursor, hasMore, stale:[{id,revision,effective,preImage,postImage,changes,indexState,indexTier}], indexStale:[{id,revision,projectionState,reason,indexTier,indexPreImage,indexPostImage}], held:[{id,reason,indexState}], noop, absent, unavailable:[{id,code}], wouldWrite}. `cursor` is the last examined id: pass it as
// `after` for the next page. `wouldWrite` is capped by `writeCap` and counts projection and index-only writes. A dry-run entry is a report, NOT a pre-image: only an apply intent is.
export async function dryRunLocalizationReconcile(env,{after,limit,writeCap,now,titlePolicy}={}){
 const examineCap=clampCap(limit,RECONCILE_EXAMINE_DEFAULT,RECONCILE_EXAMINE_MAX),writes=clampCap(writeCap,RECONCILE_WRITE_DEFAULT,RECONCILE_WRITE_MAX);
 const clock=clockOf(now),start=cursorOf(after);
 await readAuthority(env);
 const page=await filmPage(env,{after:start,limit:examineCap});
 const ids=page.slice(0,examineCap),out={examined:0,cursor:ids.length?ids.at(-1):start,hasMore:page.length>examineCap,stale:[],indexStale:[],held:[],noop:0,absent:0,unavailable:[],wouldWrite:0};
 for(const id of ids){
  out.examined++;
  const result=await classifyFilm(env,id,clock,titlePolicy);
  if(result.state==='stale'){out.stale.push({id,revision:result.revision,effective:result.plan.effective,preImage:result.plan.preImage,postImage:result.plan.postImage,changes:result.plan.changes,indexState:result.index?.state??null,indexTier:result.index?.tier??null});if(out.wouldWrite<writes)out.wouldWrite++;}
  else if(result.state==='index_stale'){out.indexStale.push({id,revision:result.revision,projectionState:result.plan.state,reason:result.reason,indexTier:result.index.tier,indexPreImage:result.index.preImage,indexPostImage:result.index.postImage});if(out.wouldWrite<writes)out.wouldWrite++;}
  else if(result.state==='held')out.held.push({id,reason:result.reason,indexState:result.index?.state??null});
  else if(result.state==='absent')out.absent++;
  else if(result.state==='unavailable')out.unavailable.push({id,code:result.code});
  else out.noop++;
 }
 return out;
}

// DIAGNOSE (AIR-683): the read-only census of the live cohort. Every Film is classified by the SAME function the dry run uses (`classifyFilm`, over readReconcilePlan: the AIR-663 resolver and planner,
// owner precedence and merged ancestors included; never an SQL guess of an effective value). It records nothing, opens no receipt and writes nothing, and returns AGGREGATES only (counts, reasons, error
// codes, bounded id lists; never a stored row, an image or a value).
// RANGE, NOT CATALOG. A call reports the contiguous range of Films it examined after `after`. `complete` is true only for a call that started at the first Film (`fromStart`) AND reached the end of the
// table (`reachedEnd`): a suffix that starts after every stale Film is a clean range, never a clean catalog. `zeroEligible` = `complete` && `rangeClean` and nothing else. A resumed call is never
// `complete`; the caller (the Controller) sums contiguous ranges from the first Film to a `reachedEnd` range and claims zero only when every range is `rangeClean` with identical pins.
// REAL LIMIT. D1 allows 1,000 queries per Worker invocation on Paid and counts a db.batch() as ONE query (https://developers.cloudflare.com/d1/platform/limits/, 20 Nov 2026). The planner needs about 12
// queries per Film, so a call COUNTS its own D1 calls (every statement execution and every batch) and stops before the next Film when the count, the largest per-Film cost seen and the closing pin reads
// would exceed the limit (`stopped: 'd1_query_budget'`, resume at `cursor`). It is a counted stop against the provider limit, not a product quota. The wall-time budget is a SOFT stop between Films
// (`stopped: 'budget'`), not a hard request deadline. Both stops are NORMAL continuation; a failure is reported in `failure` and is never a continuation.
// PINS. The Film/Person marker (state, generation, schema version, baseline) and the owner-review domain (mode, writes, generation) are read at the start and at the end and compared (`pinsStable`);
// the start gate requires marker `open` and an owner-review domain `d1` with writes `open` or `held` (otherwise the call refuses, even for an empty table). Census of observations at the time each Film
// was read, not a global snapshot.
export const DIAGNOSE_BUDGET_DEFAULT_MS=20000;
export const DIAGNOSE_BUDGET_MAX_MS=25000;
export const DIAGNOSE_IDS_MAX=200;
export const DIAGNOSE_D1_QUERY_LIMIT=1000;
// Queries reserved for the closing pin reads (marker inventory, version, marker rows, owner-review row) with a margin, and the first-Film estimate before any Film has been measured.
const DIAGNOSE_END_RESERVE=10,DIAGNOSE_FIRST_FILM_ESTIMATE=16;
const bump=(map,key)=>{map[key]=(map[key]||0)+1;};
const STATEMENT=Symbol('statement');
// Counts every D1 execution of a call. A prepared statement counts when it is executed (first, all, run, raw); a batch counts once, as D1 does. Statements prepared here are unwrapped for batch.
// With `limit` (AIR-666) the meter also ENFORCES: an execution that would be the limit+1th is refused locally with `d1_query_budget` BEFORE it reaches the binding, so no query beyond the budget is
// ever sent. Without it the meter only counts, exactly as before.
export function countedEnv(env,{limit=null}={}){
 const db=database(env),counter={n:0};
 if(!db)throw failed('film_person_unavailable');
 const tick=()=>{if(limit!==null&&counter.n>=limit)throw failed('d1_query_budget');counter.n++;};
 const wrap=statement=>({[STATEMENT]:statement,bind:(...args)=>wrap(statement.bind(...args)),first:(...args)=>{tick();return statement.first(...args);},all:(...args)=>{tick();return statement.all(...args);},run:(...args)=>{tick();return statement.run(...args);},raw:(...args)=>{tick();return statement.raw(...args);}});
 const wrapped={prepare:sql=>wrap(db.prepare(sql)),batch:statements=>{tick();return db.batch(statements.map(item=>item?.[STATEMENT]??item));}};
 return {env:typeof env.prepare==='function'?wrapped:{...env,DB:wrapped},counter};
}
async function readPins(env){
 const filmPerson=await readAuthority(env);
 const db=database(env);
 let owner;
 try{owner=await one(db,'SELECT mode,generation,writes FROM owner_review_authority WHERE id=1');}
 catch(error){throw failed('localization_owner_unavailable',error);}
 if(!owner)throw failed('localization_owner_unavailable');
 return {filmPerson:{state:filmPerson.state,generation:filmPerson.generation,version:filmPerson.version,baseline:filmPerson.baseline},ownerReview:{mode:owner.mode,writes:owner.writes,generation:owner.generation}};
}
const pinsEqual=(first,second)=>JSON.stringify(first)===JSON.stringify(second);
export async function diagnoseLocalizationCohort(env,{after,budgetMs,queryBudget,now,clock=Date.now,titlePolicy}={}){
 if(budgetMs!==undefined&&(!Number.isInteger(budgetMs)||budgetMs<1||budgetMs>DIAGNOSE_BUDGET_MAX_MS))throw failed('film_person_invalid');
 if(queryBudget!==undefined&&(!Number.isInteger(queryBudget)||queryBudget<1||queryBudget>DIAGNOSE_D1_QUERY_LIMIT))throw failed('film_person_invalid');
 const limit=queryBudget??DIAGNOSE_D1_QUERY_LIMIT,budget=budgetMs??DIAGNOSE_BUDGET_DEFAULT_MS,started=clock(),startCursor=cursorOf(after);
 const {env:counted,counter}=countedEnv(env);
 const first=await readPins(counted);
 if(first.filmPerson.state!=='open'||first.ownerReview.mode!=='d1'||!['open','held'].includes(first.ownerReview.writes))throw failed(first.filmPerson.state!=='open'?'localization_authority_not_open':'localization_owner_unavailable');
 const out={policy:filmTitlePolicyId(titlePolicy??ACTIVE_FILM_TITLE_POLICY),fromStart:startCursor==='',reachedEnd:false,complete:false,startedAfter:startCursor,cursor:startCursor,examined:0,stale:0,indexStale:0,noop:0,absent:0,held:0,heldByReason:{},unavailable:0,unavailableByCode:{},staleIds:[],indexStaleIds:[],unavailableIds:[],staleIdsTruncated:false,indexStaleIdsTruncated:false,unavailableIdsTruncated:false,stopped:null,failure:null,pins:{start:first,end:null},pinsStable:false,rangeClean:false,zeroEligible:false,d1Queries:0,d1QueryLimit:limit,maxQueriesPerFilm:0,elapsedMs:0};
 let cursor=startCursor;
 pages:for(;;){
  let ids,more;
  try{const page=await filmPage(counted,{after:cursor,limit:RECONCILE_EXAMINE_MAX});ids=page.slice(0,RECONCILE_EXAMINE_MAX);more=page.length>RECONCILE_EXAMINE_MAX;}
  catch(error){out.failure=error?.code||'film_person_unavailable';break;}
  for(const id of ids){
   if(counter.n+Math.max(out.maxQueriesPerFilm,DIAGNOSE_FIRST_FILM_ESTIMATE)+DIAGNOSE_END_RESERVE>limit){out.stopped='d1_query_budget';break pages;}
   if(clock()-started>=budget){out.stopped='budget';break pages;}
   const before=counter.n;
   let result;
   try{result=await classifyFilm(counted,id,now,titlePolicy);}
   catch(error){out.failure=error?.code||'film_person_unavailable';break pages;}
   out.maxQueriesPerFilm=Math.max(out.maxQueriesPerFilm,counter.n-before);
   out.examined++;cursor=id;out.cursor=id;
   if(result.state==='stale'){out.stale++;if(out.staleIds.length<DIAGNOSE_IDS_MAX)out.staleIds.push(id);else out.staleIdsTruncated=true;}
   else if(result.state==='index_stale'){out.indexStale++;if(out.indexStaleIds.length<DIAGNOSE_IDS_MAX)out.indexStaleIds.push(id);else out.indexStaleIdsTruncated=true;}
   else if(result.state==='held'){out.held++;bump(out.heldByReason,result.reason);}
   else if(result.state==='absent')out.absent++;
   else if(result.state==='unavailable'){out.unavailable++;bump(out.unavailableByCode,result.code);if(out.unavailableIds.length<DIAGNOSE_IDS_MAX)out.unavailableIds.push(id);else out.unavailableIdsTruncated=true;}
   else out.noop++;
  }
  if(!more){out.reachedEnd=true;break;}
 }
 try{
  out.pins.end=await readPins(counted);
  out.pinsStable=pinsEqual(first,out.pins.end);
 }catch{out.pinsStable=false;}
 out.d1Queries=counter.n;
 out.complete=out.fromStart&&out.reachedEnd&&out.failure===null;
 out.rangeClean=out.stale===0&&out.indexStale===0&&out.unavailable===0&&out.failure===null&&out.pinsStable;
 out.zeroEligible=out.complete&&out.rangeClean;
 out.elapsedMs=clock()-started;
 return out;
}

// PARITY (AIR-876, ADR 0243 decision 3/§8/§10; budget and orphan review fixes): the read-only, resumable full-catalog comparison of
// the stored derived index with the unit the shared planner derives from authority, plus a bounded orphan scan over both index tables'
// own keys. THREE resumable dimensions, each contiguous from its start cursor: the Film walk (every admitted Film in id order —
// members and non-members alike, no membership/show/rating/prediction condition), the sort-key orphan walk and the term-key orphan
// walk. A missing-parent index row (a film_id with no Film row — unreachable from the Film walk) is found only by the orphan walks;
// a redirect source still carrying rows is counted by the Film walk (`orphanIndex`). `zeroDifferences` only when every dimension
// completes from its first key, the pins are stable and no examined range was stale, unavailable or orphaned — a skipped or
// unavailable range never counts as zero, and a resumed call is never complete. While the schema was not read yet
// (`schemaState:'unread'`, a stop before the schema read) or the 0060 tables are absent (`schemaState:'absent'`) nothing is examined and zero is never claimed; a
// partial schema refuses (`film_search_index_schema_inconsistent`).
// BUDGET, ENFORCED. The call runs behind the enforcing counted meter (`countedEnv` with its hard limit: an execution beyond the limit
// is refused locally before it reaches the binding), so `d1Queries` never exceeds `d1QueryLimit` — opening pins, schema and page
// reads and closing pins included. The per-Film and per-page estimates (largest cost measured, closing-pin reserve) stop BEFORE the
// next unit; a Film or page the budget cuts mid-way is not counted and the cursor stays at the last fully classified key, so progress
// is never advanced across an unassessed range. A budget too small to classify anything is a typed refusal (`failure:
// 'd1_query_budget'`, examined 0), distinct from a domain unavailability (counted per Film). The wall-time budget is a soft stop
// between units (`stopped:'budget'`). Aggregates only: counts, error codes and bounded id lists, never a stored row or a title value.
const PARITY_FIRST_FILM_ESTIMATE=16,PARITY_PAGE_ESTIMATE=8;
export async function diagnoseFilmSearchParity(env,{after,sortAfter,termAfter,budgetMs,queryBudget,now,clock=Date.now,titlePolicy}={}){
 if(budgetMs!==undefined&&(!Number.isInteger(budgetMs)||budgetMs<1||budgetMs>DIAGNOSE_BUDGET_MAX_MS))throw failed('film_person_invalid');
 if(queryBudget!==undefined&&(!Number.isInteger(queryBudget)||queryBudget<1||queryBudget>DIAGNOSE_D1_QUERY_LIMIT))throw failed('film_person_invalid');
 const limit=queryBudget??DIAGNOSE_D1_QUERY_LIMIT,budget=budgetMs??DIAGNOSE_BUDGET_DEFAULT_MS,started=clock(),startCursor=cursorOf(after),startSort=cursorOf(sortAfter),startTerm=cursorOf(termAfter);
 const {env:counted,counter}=countedEnv(env,{limit});
 const out={policy:filmTitlePolicyId(titlePolicy??ACTIVE_FILM_TITLE_POLICY),schemaState:'unread',fromStart:startCursor==='',reachedEnd:false,complete:false,startedAfter:startCursor,cursor:startCursor,examined:0,indexExact:0,indexStale:0,projectionStale:0,projectionHeld:0,projectionNoop:0,absent:0,unavailable:0,unavailableByCode:{},orphanIndex:0,indexStaleIds:[],indexStaleIdsTruncated:false,unavailableIds:[],unavailableIdsTruncated:false,sortFromStart:startSort==='',sortReachedEnd:false,sortCursor:startSort,sortExamined:0,sortOrphans:0,sortOrphanIds:[],sortOrphanIdsTruncated:false,termFromStart:startTerm==='',termReachedEnd:false,termCursor:startTerm,termExamined:0,termOrphans:0,termOrphanIds:[],termOrphanIdsTruncated:false,orphansComplete:false,stopped:null,failure:null,pins:{start:null,end:null},pinsStable:false,rangeClean:false,zeroDifferences:false,policyConverged:false,d1Queries:0,d1QueryLimit:limit,maxQueriesPerFilm:0,elapsedMs:0};
 const finish=()=>{out.d1Queries=counter.n;out.complete=out.fromStart&&out.reachedEnd&&out.failure===null&&out.schemaState==='present';out.orphansComplete=out.schemaState==='present'&&out.sortFromStart&&out.termFromStart&&out.sortReachedEnd&&out.termReachedEnd&&out.failure===null;out.rangeClean=out.schemaState==='present'&&out.indexStale===0&&out.unavailable===0&&out.orphanIndex===0&&out.sortOrphans===0&&out.termOrphans===0&&out.failure===null&&out.pinsStable;out.zeroDifferences=out.complete&&out.orphansComplete&&out.rangeClean;
 // AIR-935 P1.2a: the COMBINED, policy-bound convergence verdict. `zeroDifferences` keeps its index-only semantics (S4). `policyConverged` additionally requires the stored PROJECTION to equal the one the policy
 // derives (no stale projection). A held projection (`projectionHeld`) and an absent Film (`absent`) are classified separately, never read as a match and never as a difference; the operator reads them beside the verdict. An absent Film is a redirect or a missing Film, counted in `absent`, not a difference.
 out.policyConverged=out.zeroDifferences&&out.projectionStale===0;out.elapsedMs=clock()-started;return out;};
 let first;
 try{first=await readPins(counted);}
 catch(error){if(budgetHitOf(error)){out.stopped='d1_query_budget';out.failure='d1_query_budget';return finish();}throw error;}
 out.pins.start=first;
 if(first.filmPerson.state!=='open'||first.ownerReview.mode!=='d1'||!['open','held'].includes(first.ownerReview.writes))throw failed(first.filmPerson.state!=='open'?'localization_authority_not_open':'localization_owner_unavailable');
  try{out.schemaState=await filmSearchIndexSchemaState(database(counted));}
  catch(error){if(budgetHitOf(error)){out.stopped='d1_query_budget';out.failure='d1_query_budget';return finish();}throw error;}
  if(out.schemaState==='inconsistent')throw failed('film_search_index_schema_inconsistent');
 if(out.schemaState==='present'){
  let cursor=startCursor;
  pages:for(;;){
   let ids,more;
   try{const page=await filmPage(counted,{after:cursor,limit:RECONCILE_EXAMINE_MAX});ids=page.slice(0,RECONCILE_EXAMINE_MAX);more=page.length>RECONCILE_EXAMINE_MAX;}
   catch(error){if(budgetHitOf(error))out.stopped='d1_query_budget';else out.failure=error?.code||'film_person_unavailable';break;}
   for(const id of ids){
    if(counter.n+Math.max(out.maxQueriesPerFilm,PARITY_FIRST_FILM_ESTIMATE)+DIAGNOSE_END_RESERVE>limit){out.stopped='d1_query_budget';break pages;}
    if(clock()-started>=budget){out.stopped='budget';break pages;}
    const before=counter.n;
    let result;
    try{result=await classifyFilm(counted,id,now,titlePolicy);}
    catch(error){if(budgetHitOf(error))out.stopped='d1_query_budget';else out.failure=error?.code||'film_person_unavailable';break pages;}
    if(result.state==='unavailable'&&result.code==='d1_query_budget'){out.stopped='d1_query_budget';break pages;}
    out.maxQueriesPerFilm=Math.max(out.maxQueriesPerFilm,counter.n-before);
    if(result.state==='absent'){
     let image;
     try{image=await readIndexImage(counted,id);}
     catch(error){if(budgetHitOf(error))out.stopped='d1_query_budget';else out.failure=error?.code||'film_person_unavailable';break pages;}
     out.examined++;cursor=id;out.cursor=id;out.absent++;
     if(image.terms.length||image.sort)out.orphanIndex++;
    }else if(result.state==='unavailable'){out.examined++;cursor=id;out.cursor=id;out.unavailable++;bump(out.unavailableByCode,result.code);if(out.unavailableIds.length<DIAGNOSE_IDS_MAX)out.unavailableIds.push(id);else out.unavailableIdsTruncated=true;}
    else{
     out.examined++;cursor=id;out.cursor=id;
     if(result.plan?.state==='write')out.projectionStale++;
     else if(result.plan?.state==='held')out.projectionHeld++;
     else out.projectionNoop++;
     if(result.index?.state==='stale'){out.indexStale++;if(out.indexStaleIds.length<DIAGNOSE_IDS_MAX)out.indexStaleIds.push(id);else out.indexStaleIdsTruncated=true;}
     else out.indexExact++;
    }
   }
   if(!more){out.reachedEnd=true;break;}
  }
  // The orphan dimensions: bounded keyset pages over each index table's own film_id key, existence proved against the Film primary
  // key in one IN probe per page. A page the budget cuts is not counted and its cursor does not advance.
  const orphanWalk=async(kind)=>{
   const isSort=kind==='sort';
   const cursorKey=isSort?'sortCursor':'termCursor',reachedKey=isSort?'sortReachedEnd':'termReachedEnd',examinedKey=isSort?'sortExamined':'termExamined',orphansKey=isSort?'sortOrphans':'termOrphans',idsKey=isSort?'sortOrphanIds':'termOrphanIds',truncKey=isSort?'sortOrphanIdsTruncated':'termOrphanIdsTruncated';
   let pageMax=0;
   for(;;){
    if(out.failure)return;
    if(counter.n+Math.max(pageMax,PARITY_PAGE_ESTIMATE)+DIAGNOSE_END_RESERVE>limit){out.stopped='d1_query_budget';return;}
    if(clock()-started>=budget){out.stopped='budget';return;}
    const before=counter.n;
    try{
     const sql=isSort?'SELECT film_id FROM film_search_sort WHERE film_id>? ORDER BY film_id LIMIT ?':"SELECT film_id FROM film_search_term INDEXED BY film_search_term_by_film WHERE film_id>? GROUP BY film_id ORDER BY film_id LIMIT ?";
     const page=await many(database(counted),sql,[out[cursorKey],RECONCILE_EXAMINE_MAX+1]);
     const pageIds=page.map(row=>row.film_id).slice(0,RECONCILE_EXAMINE_MAX),more=page.length>RECONCILE_EXAMINE_MAX;
     if(pageIds.length){
      const existing=new Set();
      for(let at=0;at<pageIds.length;at+=50){const part=pageIds.slice(at,at+50);for(const row of await many(database(counted),`SELECT id FROM film WHERE id IN (${part.map(()=>'?').join(',')})`,part))existing.add(row.id);}
      for(const orphanId of pageIds)if(!existing.has(orphanId)){out[orphansKey]++;if(out[idsKey].length<DIAGNOSE_IDS_MAX)out[idsKey].push(orphanId);else out[truncKey]=true;}
      out[examinedKey]+=pageIds.length;out[cursorKey]=pageIds.at(-1);
     }
     pageMax=Math.max(pageMax,counter.n-before);
     if(!more){out[reachedKey]=true;return;}
    }catch(error){
     if(budgetHitOf(error)){out.stopped='d1_query_budget';return;}
     out.failure=error?.code||'film_person_unavailable';return;
    }
   }
  };
  await orphanWalk('sort');
  await orphanWalk('term');
  // A budget that classified nothing in any dimension is a typed refusal, not a resumable stop.
  if(out.examined===0&&out.sortExamined===0&&out.termExamined===0&&out.stopped==='d1_query_budget'&&out.failure===null)out.failure='d1_query_budget';
 }
 try{
  out.pins.end=await readPins(counted);
  out.pinsStable=pinsEqual(first,out.pins.end);
 }catch{out.pinsStable=false;}
 return finish();
}

// CANDIDATE CENSUS: read only. Reuses the diagnose/parity walk, pins, counted meter and `readReconcilePlan`. For each Film it
// derives the current-policy unit and the candidate unit (`film_russian_first/v1`) and compares both with the stored projection
// and index. Three populations, counts and ids only, never a title or a stored value:
//   displayChanged  the current-policy display title differs from the candidate title, and the candidate winner is value-bound `ru`
//                   (`declaredLanguage`); Cyrillic without language evidence is never a signal;
//   divergent       the stored projection or index differs from the unit the candidate derives, including already-stale rows and
//                   provenance-only differences; this is the write cohort;
//   work            projection, term and sort rows that divergence would rewrite, plus the term-index distinct ids and rows per film.
// MCP tools are not extended and still run the active policy. A production census remains a separately authorized read.
const CENSUS_FIRST_FILM_ESTIMATE=32,CENSUS_PAGE_ESTIMATE=8;
const parseCensusProvenance=text=>{if(text==null)return null;try{return JSON.parse(text);}catch{return null;}};
const censusTitle=plan=>plan?.effective?.value??null;
function censusValueBoundRussian(snapshot,effective){
 if(!effective||effective.tier!=='automatic'||typeof effective.source!=='string')return false;
 const row=(snapshot?.sources||[]).find(item=>item.source===effective.source);
 if(!row)return false;
 return declaredLanguage({value:row.value,provenance:parseCensusProvenance(row.provenance_json)})==='ru';
}
const censusBucket=n=>n<=0?'0':n<=4?'1-4':n<=16?'5-16':'17+';
const censusPush=(out,list,trunc,id)=>{if(out[list].length<DIAGNOSE_IDS_MAX)out[list].push(id);else out[trunc]=true;};
function censusDiverges(plan,index){
 const outcome=reconcileOutcomeOf(plan,index);
 return outcome==='stale'||outcome==='index_stale';
}
export async function diagnoseFilmRussianFirstCensus(env,{after,termAfter,budgetMs,queryBudget,now,clock=Date.now}={}){
 if(budgetMs!==undefined&&(!Number.isInteger(budgetMs)||budgetMs<1||budgetMs>DIAGNOSE_BUDGET_MAX_MS))throw failed('film_person_invalid');
 if(queryBudget!==undefined&&(!Number.isInteger(queryBudget)||queryBudget<1||queryBudget>DIAGNOSE_D1_QUERY_LIMIT))throw failed('film_person_invalid');
 const currentPolicy=ACTIVE_FILM_TITLE_POLICY,candidatePolicy=FILM_TITLE_POLICY_RUSSIAN_FIRST;
 const limit=queryBudget??DIAGNOSE_D1_QUERY_LIMIT,budget=budgetMs??DIAGNOSE_BUDGET_DEFAULT_MS,started=clock(),startCursor=cursorOf(after),startTerm=cursorOf(termAfter);
 const {env:counted,counter}=countedEnv(env,{limit});
 const emptyBuckets=()=>({'0':0,'1-4':0,'5-16':0,'17+':0});
 const out={currentPolicy:filmTitlePolicyId(currentPolicy),candidatePolicy:filmTitlePolicyId(candidatePolicy),schemaState:'unread',fromStart:startCursor==='',reachedEnd:false,complete:false,startedAfter:startCursor,cursor:startCursor,examined:0,displayChanged:0,displayChangedIds:[],displayChangedIdsTruncated:false,displayChangedWithoutEvidence:0,displayChangedWithoutEvidenceIds:[],displayChangedWithoutEvidenceIdsTruncated:false,identityOnly:0,identityOnlyIds:[],identityOnlyIdsTruncated:false,currentDivergent:0,currentDivergentIds:[],currentDivergentIdsTruncated:false,divergent:0,divergentIds:[],divergentIdsTruncated:false,projectionStale:0,indexStale:0,held:0,heldByReason:{},absent:0,unavailable:0,unavailableByCode:{},unavailableIds:[],unavailableIdsTruncated:false,work:{films:0,projectionRows:0,sortRows:0,termRows:0,termRowsStored:0},workDistribution:{termRowsPerFilm:emptyBuckets(),maxTermRows:0},termFromStart:startTerm==='',termReachedEnd:false,termCursor:startTerm,termExamined:0,termIndexDistinctIds:0,termIndexRows:0,termRowsPerFilm:emptyBuckets(),termRowsPerFilmMax:0,stopped:null,failure:null,pins:{start:null,end:null},pinsStable:false,rangeClean:false,d1Queries:0,d1QueryLimit:limit,maxQueriesPerFilm:0,elapsedMs:0};
 const finish=()=>{out.d1Queries=counter.n;out.complete=out.fromStart&&out.reachedEnd&&out.termFromStart&&out.termReachedEnd&&out.failure===null&&out.schemaState==='present';out.rangeClean=out.schemaState==='present'&&out.unavailable===0&&out.displayChangedWithoutEvidence===0&&out.failure===null&&out.pinsStable;out.elapsedMs=clock()-started;return out;};
 let first;
 try{first=await readPins(counted);}
 catch(error){if(budgetHitOf(error)){out.stopped='d1_query_budget';out.failure='d1_query_budget';return finish();}throw error;}
 out.pins.start=first;
 if(first.filmPerson.state!=='open'||first.ownerReview.mode!=='d1'||!['open','held'].includes(first.ownerReview.writes))throw failed(first.filmPerson.state!=='open'?'localization_authority_not_open':'localization_owner_unavailable');
 try{out.schemaState=await filmSearchIndexSchemaState(database(counted));}
 catch(error){if(budgetHitOf(error)){out.stopped='d1_query_budget';out.failure='d1_query_budget';return finish();}throw error;}
 if(out.schemaState==='inconsistent')throw failed('film_search_index_schema_inconsistent');
 if(out.schemaState==='present'){
  let cursor=startCursor;
  pages:for(;;){
   let ids,more;
   try{const page=await filmPage(counted,{after:cursor,limit:RECONCILE_EXAMINE_MAX});ids=page.slice(0,RECONCILE_EXAMINE_MAX);more=page.length>RECONCILE_EXAMINE_MAX;}
   catch(error){if(budgetHitOf(error))out.stopped='d1_query_budget';else out.failure=error?.code||'film_person_unavailable';break;}
   for(const id of ids){
    if(counter.n+Math.max(out.maxQueriesPerFilm,CENSUS_FIRST_FILM_ESTIMATE)+DIAGNOSE_END_RESERVE>limit){out.stopped='d1_query_budget';break pages;}
    if(clock()-started>=budget){out.stopped='budget';break pages;}
    const before=counter.n,at=clockOf(now)();
    let current,candidate;
    try{
     current=await readReconcilePlan(counted,id,{at,policy:currentPolicy});
     candidate=await readReconcilePlan(counted,id,{at,policy:candidatePolicy});
    }catch(error){
     if(budgetHitOf(error)){out.stopped='d1_query_budget';break pages;}
     if(!error?.code||error.code==='film_person_unavailable'&&!error.cause){out.failure=error?.code||'film_person_unavailable';break pages;}
     out.maxQueriesPerFilm=Math.max(out.maxQueriesPerFilm,counter.n-before);
     out.examined++;cursor=id;out.cursor=id;out.unavailable++;bump(out.unavailableByCode,error.code);censusPush(out,'unavailableIds','unavailableIdsTruncated',id);
     continue;
    }
    out.maxQueriesPerFilm=Math.max(out.maxQueriesPerFilm,counter.n-before);
    out.examined++;cursor=id;out.cursor=id;
    if(current.plan.state==='absent'||candidate.plan.state==='absent'){out.absent++;continue;}
    if(current.plan.state==='held'||candidate.plan.state==='held'){out.held++;bump(out.heldByReason,candidate.plan.reason||current.plan.reason);}
    const currentTitle=censusTitle(current.plan),candidateTitle=censusTitle(candidate.plan);
    const titlesDiffer=currentTitle!==candidateTitle;
    if(titlesDiffer&&censusValueBoundRussian(candidate.snapshot,candidate.plan.effective)){out.displayChanged++;censusPush(out,'displayChangedIds','displayChangedIdsTruncated',id);}
    else if(titlesDiffer){out.displayChangedWithoutEvidence++;censusPush(out,'displayChangedWithoutEvidenceIds','displayChangedWithoutEvidenceIdsTruncated',id);}
    if(censusDiverges(current.plan,current.index)){out.currentDivergent++;censusPush(out,'currentDivergentIds','currentDivergentIdsTruncated',id);}
    if(censusDiverges(candidate.plan,candidate.index)){
     out.divergent++;censusPush(out,'divergentIds','divergentIdsTruncated',id);
     if(candidate.plan.state==='write'){out.projectionStale++;out.work.projectionRows++;}
     if(candidate.index?.state==='stale'){
      out.indexStale++;
      const storedTerms=candidate.index.preImage?.terms?.length??0,expectedTerms=candidate.index.postImage?.terms?.length??0;
      const storedSort=candidate.index.preImage?.sort??null,expectedSort=candidate.index.postImage?.sort??null;
      out.work.termRows+=expectedTerms;out.work.termRowsStored+=storedTerms;
      if(canonicalJson(storedSort)!==canonicalJson(expectedSort))out.work.sortRows++;
      out.work.films++;
      out.workDistribution.termRowsPerFilm[censusBucket(expectedTerms)]++;
      out.workDistribution.maxTermRows=Math.max(out.workDistribution.maxTermRows,expectedTerms);
     }else if(candidate.plan.state==='write')out.work.films++;
     if(!titlesDiffer){out.identityOnly++;censusPush(out,'identityOnlyIds','identityOnlyIdsTruncated',id);}
    }
   }
   if(!more){out.reachedEnd=true;break;}
  }
  let pageMax=0;
  for(;;){
   if(out.failure||out.stopped)break;
   if(counter.n+Math.max(pageMax,CENSUS_PAGE_ESTIMATE)+DIAGNOSE_END_RESERVE>limit){out.stopped='d1_query_budget';break;}
   if(clock()-started>=budget){out.stopped='budget';break;}
   const before=counter.n;
   try{
    const page=await many(database(counted),"SELECT film_id, COUNT(*) AS n FROM film_search_term INDEXED BY film_search_term_by_film WHERE film_id>? GROUP BY film_id ORDER BY film_id LIMIT ?",[out.termCursor,RECONCILE_EXAMINE_MAX+1]);
    const rows=page.slice(0,RECONCILE_EXAMINE_MAX),more=page.length>RECONCILE_EXAMINE_MAX;
    for(const row of rows){
     const n=Number(row.n)||0;
     out.termExamined++;out.termIndexDistinctIds++;out.termIndexRows+=n;
     out.termRowsPerFilm[censusBucket(n)]++;
     out.termRowsPerFilmMax=Math.max(out.termRowsPerFilmMax,n);
     out.termCursor=row.film_id;
    }
    pageMax=Math.max(pageMax,counter.n-before);
    if(!more){out.termReachedEnd=true;break;}
   }catch(error){
    if(budgetHitOf(error)){out.stopped='d1_query_budget';break;}
    out.failure=error?.code||'film_person_unavailable';break;
   }
  }
  if(out.examined===0&&out.termExamined===0&&out.stopped==='d1_query_budget'&&out.failure===null)out.failure='d1_query_budget';
 }
 try{
  out.pins.end=await readPins(counted);
  out.pinsStable=pinsEqual(first,out.pins.end);
 }catch{out.pinsStable=false;}
 return finish();
}

// APPLY: one bounded pass. input: {runId, checkpoint:{record(intent), settle(intent,result)}, after?, limit?, writeCap?, now?, policy?, approvedPins?}. The checkpoint is REQUIRED (fail closed before anything is read
// for writing). `approvedPins` (AIR-877, the AIR-664 pin shape) is asserted inside every Film batch through the receipt reservation and the domain write, exactly as on the resume path; absent it keeps the exact prior behaviour. For each examined Film: a noop, held or absent Film opens no receipt; a stale one becomes an immutable intent (the plan read once, at ONE stable `at`), `checkpoint.record(intent)`
// must resolve before the write is permitted (a throw stops the pass with nothing written for that Film), the write is ONE receipted, atomic, fenced batch under the intent's request id, and
// `checkpoint.settle(intent, {state:'applied'|'not_applied'|'unknown', ...})` records the outcome. The pass stops writing at `writeCap`; a replan refusal (`localization_inputs_moved`,
// `localization_owner_moved`, `film_person_revision_conflict`: definite not-applied) leaves the Film `moved` for the next run; any other error stops the pass.
// EVERY exit returns what it did and never throws after the first Film is touched: {examined, cursor (the last Film FULLY settled, the resume point), written:[intent], uncertain:[intent], moved, held,
// noop, absent, stopped, error?:{id,code}, failedId?}. A Film whose write may have committed is in `uncertain` with its intent (recover it with recoverLocalizationReconcile).
export async function applyLocalizationReconcile(env,{runId,checkpoint,after,limit,writeCap,now,policy,approvedPins,titlePolicy}={}){
 if(typeof runId!=='string'||!runId.trim()||runId.length>200)throw failed('film_person_invalid');
 const port=portOf(checkpoint);
 const examineCap=clampCap(limit,RECONCILE_EXAMINE_DEFAULT,RECONCILE_EXAMINE_MAX),writes=clampCap(writeCap,RECONCILE_WRITE_DEFAULT,RECONCILE_WRITE_MAX);
 const clock=clockOf(now),start=cursorOf(after);
 assertWritable(await readAuthority(env));
 const page=await filmPage(env,{after:start,limit:examineCap});
 const ids=page.slice(0,examineCap);
 const out={examined:0,cursor:start,hasMore:page.length>examineCap,written:[],uncertain:[],moved:[],held:[],noop:0,indexStale:0,absent:0,stopped:null};
 // Any stop leaves the failed Film (and the Films after it) unprocessed, so a stopped page ALWAYS reports a continuation; `cursor` stays at the last Film fully settled.
 const stop=(id,code,extra={})=>{out.stopped=code;out.failedId=id;out.error={id,code,...extra};out.hasMore=true;};
 for(const id of ids){
  if(out.written.length>=writes){out.stopped='write_cap';out.hasMore=true;break;}
  out.examined++;
  let intent=null;
  try{
   const at=clock();
   const {plan,inputs,revision,index}=await readReconcilePlan(env,id,{at,policy:titlePolicy});
   const outcome=reconcileOutcomeOf(plan,index);
   if(outcome==='index_stale')out.indexStale++;
   if(outcome==='held'){out.held.push({id,reason:plan.reason,...(index?{indexState:index.state}:{})});out.cursor=id;continue;}
   if(outcome==='absent'){out.absent++;out.cursor=id;continue;}
   if(outcome==='noop'){out.noop++;out.cursor=id;continue;}
   intent=await intentOf({runId,at,revision,inputs,plan,index});
  }catch(error){stop(id,budgetHitOf(error)?'d1_query_budget':error?.code||'unclassified');break;}
  // Fail closed: nothing is written for this Film unless its intent is durably recorded. The Film was read, so it stays counted as examined.
  try{await port.record(intent);}catch(error){stop(id,CHECKPOINT_FAILED,{cause:error?.code||null});break;}
  const result=await commitIntent(env,port,intent,{clock,policy,approvedPins,titlePolicy});
  if(result.state==='applied')out.written.push(intent);
  else if(result.state==='not_applied')out.moved.push({id,code:result.errorClass});
  else out.uncertain.push(intent);
  // A failed durable settlement is never completion: the pass stops and the Film is not passed over.
  if(result.settleError){stop(id,'localization_checkpoint_settle_failed',{cause:result.settleError});break;}
  if(result.state==='unknown'){stop(id,result.errorClass||'unclassified');break;}
  // AIR-877 review: with operation pins supplied (the S4 page contract) a not-applied unit is NOT fully reconciled —
  // the pass stops AT it (cursor stays at the last settled Film) instead of advancing past a moved unit. Without
  // pins the legacy AIR-663 behaviour (report `moved`, advance) is exact.
  if(approvedPins&&result.state==='not_applied'){stop(id,result.errorClass||'not_applied');break;}
  out.cursor=id;
 }
 return out;
}

// AIR-935 S3a: is the pre-image a restore would write compatible with the running policy? Proved from existing evidence only, no schema. The Film as it stands NOW is re-derived under the running policy
// (projection row and, for a version 2 intent, the index unit); the pre-image is compatible only when it EQUALS that unit. A pre-image equal to another policy's unit, to a historical unit whose evidence has
// since changed, or to none is unproved and refused, even when every policy agrees today: current neutrality is not proof about a historical image. The only policy-independent images are the ones that carry no
// policy-derived content by construction, and each is justified explicitly: an ABSENT projection row (the restore deletes the row the reconciler created), a projection row of the `owner` or `reviewed` tier (those tiers
// precede every automatic policy, so the image is the same under both) and an EMPTY index pre-image (no term, no sort: the unit was never written); none of them can install another policy's title or terms. A Film that is not at the intent's post-revision, or absent, is left to the existing moved/absent refusals. The projection is compared on the columns
// the resolver decides.
const POLICY_COLUMNS=['source','value','authority'];
const unitKey=image=>image?Object.fromEntries(POLICY_COLUMNS.map(name=>[name,image[name]??null])):null;
async function restorePolicyCompatible(env,intent,titlePolicy){
 const read=await readReconcilePlan(env,intent.id,{at:intent.at,policy:titlePolicy??ACTIVE_FILM_TITLE_POLICY});
 if(!read.snapshot||read.snapshot.revision!==intent.postRevision)return true;
 const row=read.plan.state==='write'?read.plan.postImage:imageOf(read.snapshot.dimensions.localization);
 const tierOwned=intent.preImage&&(intent.preImage.authority==='owner'||intent.preImage.authority==='reviewed');
 const projectionOk=intent.preImage===null||intent.preImage===undefined||tierOwned||canonicalJson(unitKey(intent.preImage))===canonicalJson(unitKey(row));
 if(!projectionOk)return false;
 if(intent.version!==2)return true;
 const pre=intent.indexPreImage,empty=!pre||(!pre.terms?.length&&!pre.sort);
 return empty||(!!read.index&&sameFilmSearchIndexImage(pre,read.index.postImage));
}
// RESTORE: one receipted, atomic, fenced restore of ONE Film from its apply intent (the restore token). The token is validated and bound BEFORE any receipt is reserved: it must be a complete,
// self-consistent intent (explicit pre-image, complete post-image, digest and request id that recompute), its own apply receipt must exist and be `applied` with the same request id, digest,
// target and applied revision, the marker must be open and the owner-review domain D1-authoritative. A refusal writes nothing and reserves nothing.
export async function restoreLocalizationReconcile(env,{runId,token,now,policy,approvedPins,titlePolicy}={}){
 const clock=clockOf(now);
 if(typeof runId!=='string'||!runId.trim()||runId.length>200)throw failed('film_person_invalid');
 const intent=await checkIntent(token);
 if(approvedPins)fenced.approvedPinsOf(approvedPins);
 assertWritable(await readAuthority(env));
 await readOwnerReviewToken(env,intent.id);
 const original=await readReceipt(env,intent.requestId);
 if(!original||original.operation!==RECONCILE_OPERATION||original.origin!==RECONCILE_ORIGIN||original.target.kind!=='film'||original.target.id!==intent.id||original.state!=='applied'||original.appliedRevision!==intent.postRevision||original.contentDigest!==intent.digest)throw failed(RESTORE_UNBOUND);
 const digest=await restoreDigest(intent);
 const requestId=await reconcileRequestId({runId,action:'restore',id:intent.id,digest});
 // AIR-935 S3a: an exact-image restore bypasses commit/resume and writes the PRE-image, so the check is on the image it would restore, not on the policy of the apply. Before any receipt is reserved the
 // pre-image must be proved compatible with the running policy from existing evidence (restorePolicyCompatible), otherwise it is refused typed; an already-applied restore replays idempotently and read-only
 // recovery (recoverRestoreLocalization, status) is unchanged.
 {const done=await readReceipt(env,requestId);if(!(done&&done.state==='applied')&&!await restorePolicyCompatible(env,intent,titlePolicy))throw failed(RESTORE_POLICY_INCOMPATIBLE);}
 // AIR-876 review: a version 1 restore under active maintenance is refused before any receipt is reserved, unless THIS restore is
 // already applied (only that idempotent receipt-only replay of a historical effect stays recoverable; any restore that needs an index image proven is refused); absent tables keep the legacy restore.
 if(intent.version===1){
  const already=await readReceipt(env,requestId);
  const replay=already&&already.operation===RECONCILE_OPERATION&&already.origin===RECONCILE_ORIGIN&&already.target.kind==='film'&&already.target.id===intent.id&&already.state==='applied'&&already.appliedRevision===intent.postRevision+1&&already.contentDigest===digest;
  if(!replay)await assertV1IndexGate(env,RESTORE_V1_INDEX_UNPROVEN);
 }
 const outcome=await receiptedWrite(env,{requestId,operation:RECONCILE_OPERATION,origin:RECONCILE_ORIGIN,target:{kind:'film',id:intent.id},expectedRevision:intent.postRevision,digest,now:clock,policy,...(approvedPins?{approvedPins}:{})},{
  atomic:true,
  // A restore is fenced on the recorded revision and row, so a replay can never overwrite another writer: the readback proves nothing and the replay is the fenced write itself.
  readback:async()=>({digest:null}),
  revalidate:async()=>'proceed',
  run:ctx=>restoreFilmLocalization(env,{intent,at:clock(),receiptMark:mark(ctx,clock),approvedPins}),
 });
 return {...outcome,requestId};
}

// AIR-664: the durable identity of the restore of an intent (request id and digest under a run id), so an operation can read and recover the restore by ITS OWN receipt. Pure.
export async function restoreIdentity({intent: given,runId}={}){
 const intent=await checkIntent(given);
 const digest=await restoreDigest(intent);
 return {requestId:await reconcileRequestId({runId,action:'restore',id:intent.id,digest}),digest};
}
// READ ONLY recovery of a restore by its own receipt and the Film's revision and row. `applied`: the restore receipt of this identity is applied at exactly postRevision+1 (the restore committed, whatever
// the Film is now). `not_applied`: no applied restore receipt (the restore is atomic with it, so it did not commit) and the Film is still at exactly postRevision with the row equal to the post-image: safe
// to restore. `moved`: no applied restore receipt and the Film is elsewhere: definitely no effect of this request, and the Film is not restorable. `unknown`: a receipt that is not this restore.
// PURE classification of a restore against ITS receipt and the Film (one snapshot). See recoverRestoreLocalization.
function restoreClass(intent,receipt,snapshot,requestId,digest,indexImage=null){
 const image=imageOf(snapshot.dimensions.localization);
 const at={revision:snapshot.revision,rowIsPostImage:sameImage(image,intent.postImage),rowIsPreImage:sameImage(image,intent.preImage),...(intent.version===2?{indexIsPostImage:sameFilmSearchIndexImage(indexImage,intent.indexPostImage),indexIsPreImage:sameFilmSearchIndexImage(indexImage,intent.indexPreImage)}:{})};
 if(receipt&&(receipt.operation!==RECONCILE_OPERATION||receipt.origin!==RECONCILE_ORIGIN||receipt.target.kind!=='film'||receipt.target.id!==intent.id||receipt.contentDigest!==digest))return {state:'unknown',reason:'receipt_mismatch',requestId,receiptState:receipt?.state??null,nextAttemptAt:receipt?.nextAttemptAt??null,...at};
 if(receipt?.state==='applied'&&receipt.appliedRevision===intent.postRevision+1)return {state:'applied',requestId,receiptState:'applied',nextAttemptAt:receipt?.nextAttemptAt??null,...at};
 if(receipt?.state==='applied')return {state:'unknown',reason:'applied_revision_mismatch',requestId,receiptState:receipt.state,nextAttemptAt:receipt?.nextAttemptAt??null,...at};
 if(snapshot.revision===intent.postRevision&&at.rowIsPostImage&&(intent.version!==2||at.indexIsPostImage))return {state:'not_applied',requestId,receiptState:receipt?.state??null,nextAttemptAt:receipt?.nextAttemptAt??null,...at};
 return {state:'moved',requestId,receiptState:receipt?.state??null,nextAttemptAt:receipt?.nextAttemptAt??null,...at};
}
// READ ONLY recovery of a restore by its own receipt and the Film's revision and row. `applied`: the restore receipt of this identity is applied at exactly postRevision+1 (the restore committed, whatever the Film
// is now; `revision`, `rowIsPostImage` and `rowIsPreImage` say what the Film is now). `not_applied`: no applied restore receipt and the Film is still at exactly postRevision with the row equal to the post-image
// (`receiptState` and `nextAttemptAt` say whether a restore attempt may still be in flight). `moved`: no applied restore receipt and the Film is elsewhere. `unknown`: a receipt that is not this restore.
export async function recoverRestoreLocalization(env,{intent: given,runId}={}){
 const intent=await checkIntent(given);
 const {requestId,digest}=await restoreIdentity({intent,runId});
 const receipt=await readReceipt(env,requestId);
 const snapshot=await readLocalizationSnapshot(env,intent.id);
 const indexImage=intent.version===2?await readIndexImage(env,intent.id):null;
 return restoreClass(intent,receipt,snapshot,requestId,digest,indexImage);
}

// The fenced restore write. It applies ONLY while the Film is at exactly postRevision AND the stored row still equals postImage: any other writer since then moved the revision, so a restore
// would erase its work and is refused (`localization_restore_moved`, nothing written). A pre-image of null deletes the row the reconciler created. It bumps the revision, so a second restore of
// the same token is refused. The legacy source row the reconciler preserved is NOT removed (a source row is a durable resolver input, never destroyed by a restore).
async function restoreFilmLocalization(env,{intent: given,at,receiptMark,approvedPins}={}){
 // PRIVATE: reachable only through restoreLocalizationReconcile, which binds the intent to its applied receipt and the owner gate before a receipt is reserved.
 if(receiptMark===undefined||receiptMark===null)throw failed('film_person_invalid');
 const intent=await checkIntent(given);
 const id=intent.id,pre=intent.preImage,post=intent.postImage;
 fenced.text(at);
 const tail=fenced.receiptTail(receiptMark,{kind:'film',id});
 const gate=fenced.bindProducerFence(env,assertWritable(await readWriterGate(env)));
 if(approvedPins)fenced.bindApprovedPins(gate,approvedPins);
 // The owner-review domain is re-proved AT the mutation boundary with the CURRENT token (the existing two-fence gate; it need not equal the apply-time token): an owner move between the
 // wrapper's read and this batch refuses the restore (`localization_owner_moved`), which the independent Film CAS would not catch.
 const token=await readOwnerReviewToken(env,id);
 const entities=[{kind:'film',id,expected:intent.postRevision}];
 const statements=fenced.head(gate,entities);
 statements.push([fenced.assertSql('EXISTS (SELECT 1 FROM film WHERE id=?) AND NOT EXISTS (SELECT 1 FROM film_redirect WHERE from_id=?)'),[id,id]]);
 statements.push(...ownerTokenStatements(token));
 statements.push(assertImage(post,id));
 // AIR-876: an index-only intent (equal projection images) restores only the index unit; the dimension row it never changed is not
 // rewritten. The index replacement, asserted post-image first and pre-image after, rides in this same batch before the bump.
 const indexRestore=intent.version===2?[...assertIndexImage(intent.indexPostImage,id),...indexReplaceStatements(intent.indexPreImage,id),...assertIndexImage(intent.indexPreImage,id)]:[];
 if(intent.version===2&&sameImage(pre,post)){
  // dimension row unchanged by the apply: nothing to put back
 }else if(pre===null)statements.push(["DELETE FROM film_dimension WHERE film_id=? AND dimension='localization'",[id]]);
 else statements.push(["UPDATE film_dimension SET "+COLUMNS.map(name=>name+'=?').join(',')+" WHERE film_id=? AND dimension='localization'",[...COLUMNS.map(name=>pre[name]),id]]);
 if(!(intent.version===2&&sameImage(pre,post)))statements.push(assertImage(pre,id));
 statements.push([fenced.BUMP,['film',id,at]]);
 try{await fenced.commit(env,gate,statements,entities,tail,indexRestore);}
 catch(error){
  if(error?.code==='film_person_precondition'){
   let again=null;
   try{again=await readOwnerReviewToken(env,id);}catch{throw failed('localization_owner_moved',error);}
   if(again.digest!==token.digest)throw failed('localization_owner_moved',error);
  }
  if(error?.code==='film_person_revision_conflict'||error?.code==='film_person_precondition')throw failed(RESTORE_MOVED,error);
  throw error;
 }
 return {id,revision:intent.postRevision+1,restored:true,preImage:pre,...(intent.version===2?{indexPreImage:intent.indexPreImage,indexPostImage:intent.indexPostImage}:{})};
}
