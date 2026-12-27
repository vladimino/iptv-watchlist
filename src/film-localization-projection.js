// AIR-662 / ADR 0218 decision 3 (D1, Accepted). The projection-aware localization write of ONE canonical Film: the automatic source rows of film_localization_source
// AND the effective localization row (film_dimension 'localization') in ONE fenced D1 batch, so a source that the existing resolver makes effective can no longer stay
// invisible to the display readers (finding F5). DORMANT like the other canonical writers: it reaches the database only after assertWritable (marker d1/open), and only
// the metadata_sync producer calls it (operation kind film_localization_projection). Nothing here reads R2, writes Person rows, owner rows or a reviewed row.
import {assertWritable,database,failed,many,one,readAuthority} from './film-person-authority.js';
import {fenced,MUTATION_STATEMENT_CAP} from './canonical-mutations.js';
import {FILM_TITLE_POLICY,ACTIVE_FILM_TITLE_POLICY,filmTitlePolicyOfIdentity,filmTitleResolverIdentity} from './film-title-policy.js';
import {OWNER_PROJECTION,isOwnerProjection,ownerCandidatesFromEntries,resolveLocalization} from './localization-sources.js';
import {canonicalJson,digestOf} from './canonical-receipts.js';
import {LOCALIZATION_ROW,readFilmSnapshot} from './canonical-film-writers.js';
import {planFilmSearchIndexUnit} from './film-search-index-unit.js';

const ROW=LOCALIZATION_ROW;
const SOURCE=/^[a-z][a-z0-9_]{0,39}$/;
const RESERVED=new Set(['owner','dictionary','reviewed']);
const ISO=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const plain=value=>!!value&&typeof value==='object'&&!Array.isArray(value);
const parse=text=>{if(text==null)return null;try{return JSON.parse(text);}catch{return null;}};
const instant=value=>{if(typeof value!=='string'||!ISO.test(value))return null;const ms=Date.parse(value);return Number.isFinite(ms)?new Date(ms).toISOString():null;};

// One fenced batch writes the automatic source rows AND recomputes the effective localization row (film_dimension 'localization') from the source rows as they
// stand after the write, the stored reviewed/owner row and the verified owner_review_entry values of the Film and its redirect ancestors, through the EXISTING
// resolveLocalization (owner > reviewed > automatic; within automatic the fixed source order, then the newer observation, then the source name). No new precedence.
// Two fences ride in the batch: the Film revision CAS (fenced.head) and the owner-review token (marker generation plus the content of every owner row consumed).
// owner_review_entry is another domain, so the Film CAS alone does not cover it: a change of either fence between plan and commit refuses the batch and the caller replans.
// A lower tier never replaces a higher one: an owner or reviewed effective value is never written by this path (the row keeps it, or owner_review_entry owns it), and the
// SQL guard of dimensionUpsert repeats strong(). Person localization is out of scope (recordLocalizationSources, unchanged).
import {PROJECTION_OWNER_ENTRY_CAP,PROJECTION_REDIRECT_DEPTH,PROJECTION_ANCESTOR_CAP,readOwnerReviewToken,ownerTokenStatements as ownerEvidenceTokenStatements} from './film-owner-evidence.js';
export {PROJECTION_OWNER_ENTRY_CAP,PROJECTION_REDIRECT_DEPTH,PROJECTION_ANCESTOR_CAP};
// The resolver identity bound into the projection digest: a change of the resolver's order is a different operation content, never a replay of an old one.
export const PROJECTION_RESOLVER=FILM_TITLE_POLICY;
export {readOwnerReviewToken};
export const ownerTokenStatements=token=>ownerEvidenceTokenStatements(token,fenced.assertSql);

// The validated sources of a projection write against the stored source rows. Same rules as recordLocalizationSources: an automatic candidate only, a source version,
// an ISO observation (stored as UTC); a stored row of the SAME request id with the same content is a replay (this request's own committed effect), with other content a
// refusal; an observation that is not newer is stale (another request's newer observation superseded it).
function projectionSources(list,requestId,stored){
 if(!Array.isArray(list)||!list.length||list.length>ROW.sourceCap)throw failed('film_person_invalid');
 const seen=new Set(),known=new Map(stored.map(row=>[row.source,row])),write=[],skipped=[],replays=[],stale=[];
 for(const item of list){
  if(!plain(item)||typeof item.source!=='string'||!SOURCE.test(item.source)||RESERVED.has(item.source)||seen.has(item.source)||typeof item.value!=='string'||!item.value.trim()||typeof item.sourceVersion!=='string'||!item.sourceVersion.trim())throw failed('film_person_invalid');
  const provenance=item.provenance??null;
  if(provenance!==null&&(!plain(provenance)||RESERVED.has(provenance.authority)||provenance.status==='reviewed'))throw failed('film_person_invalid');
  const observedAt=instant(item.observedAt);
  if(!observedAt)throw failed('film_person_invalid');
  seen.add(item.source);
  const value=item.value.trim(),row=known.get(item.source),text=JSON.stringify(provenance);
  if(row&&row.request_id===requestId){
   if(row.value!==value||row.source_version!==item.sourceVersion||JSON.stringify(parse(row.provenance_json))!==text||row.observed_at!==observedAt)throw failed('localization_replay_mismatch');
   skipped.push({field:'source:'+item.source,reason:'replay'});replays.push(item.source);continue;
  }
  if(row&&!(observedAt>row.observed_at)){skipped.push({field:'source:'+item.source,reason:'stale'});stale.push(item.source);continue;}
  write.push({source:item.source,value,sourceVersion:item.sourceVersion,provenance,observedAt});
 }
 return {write,skipped,replays,stale};
}

// The normalized resolver inputs of a projection write (decision 3: the digest covers the source content AND the resolver inputs): the owner-review token digest (generation,
// redirect closure, every consumed owner row); the stored localization row when it is protected (reviewed/owner) or a projection of an owner decision, with its provenance;
// the stored row of every INCOMING source (a newer same-source observation that arrives after the plan moves the proof: the incoming source is then superseded and nothing is
// written under this identity); every other stored automatic source row; and the legacy provisional candidate with its version and provenance. PURE and deterministic; the
// same function binds the proof at plan time and checks it again at write and readback time, so an input that moved changes the proof and never replays an old effect under
// the old identity.
export function projectionInputs(snapshot,token,incoming,policy=ACTIVE_FILM_TITLE_POLICY){
 const names=new Set((incoming||[]).map(item=>item?.source));
 const row=snapshot.dimensions.localization;
 const sourceOf=item=>({source:item.source,value:item.value,sourceVersion:item.source_version??null,provenance:item.provenance_json??null,observedAt:item.observed_at,requestId:item.request_id??null});
 const byName=(a,b)=>a.source<b.source?-1:a.source>b.source?1:0;
 const stored=ROW.strong(row)?{status:row.status,source:row.source??null,sourceVersion:row.source_version??null,authority:row.authority??null,value:row.value??null,provenance:row.provenance_json??null}:null;
 const same=snapshot.sources.filter(item=>names.has(item.source)).map(sourceOf).sort(byName);
 const others=snapshot.sources.filter(item=>!names.has(item.source)).map(sourceOf).sort(byName);
 const legacy=row&&row.status==='provisional'&&row.value&&row.source&&!RESERVED.has(row.source)&&!snapshot.sources.some(item=>item.source===row.source)&&!names.has(row.source)?{source:row.source,value:row.value,sourceVersion:row.source_version??null,provenance:row.provenance_json??null,observedAt:row.updated_at}:null;
 return {resolver:filmTitleResolverIdentity(policy),owner:token.digest,stored,same,others,legacy};
}
// Read only. The proof of ONE Film for the sources a producer is about to hand over.
export async function readProjectionInputs(env,id,incoming,policy){
 const snapshot=await readFilmSnapshot(env,id);
 const token=await readOwnerReviewToken(env,id);
 return projectionInputs(snapshot,token,incoming,policy);
}

// An owner projection row (see isOwnerProjection of localization-sources.js, the one definition shared with the resolver input construction and the parity reader): the row this
// writer materialized from a verified owner decision. It is a PROJECTION of the current owner_review_entry, not an independent owner authority: once the decision is revoked or
// changed the row is stale, is never protected by the strong() guard and never counts as an owner input to the resolver, so a new automatic observation replaces it. A genuine legacy
// owner/reviewed row (no marker) keeps its control.
// The upsert of a projection row: the guard of `writeFilmFacts` plus the replacement of an owner projection row (the only reviewed row this writer may replace by itself).
export const PROJECTION_UPSERT=ROW.upsert()+" OR (CASE WHEN json_valid(film_dimension.provenance_json) THEN json_extract(film_dimension.provenance_json,'$.projection') END)='"+OWNER_PROJECTION+"' AND film_dimension.authority='owner'";

// A legacy provisional row of a source that has no source row is an actual resolver candidate (see projectionInputs `legacy`) and the SOLE durable record of that value. Replacing the
// stored row would lose that input silently, so the same batch records it as a source row first (`ON CONFLICT DO NOTHING`, request id of this write, observed_at the row's own clock,
// version and provenance unchanged): the resolver input is identical, now durable. A candidate that cannot be recorded losslessly (no version, an unparseable clock or provenance)
// holds the write conservatively until a separately authorized repair; nothing is lost silently.
export function legacyCandidate(snapshot,names){
 const row=snapshot.dimensions.localization;
 if(!row||row.status!=='provisional'||!row.value||!row.source||RESERVED.has(row.source)||names.has(row.source)||snapshot.sources.some(item=>item.source===row.source))return null;
 const observedAt=instant(row.updated_at),version=typeof row.source_version==='string'?row.source_version.trim():'';
 let provenance=null;
 try{provenance=JSON.stringify(JSON.parse(row.provenance_json??'null'));}catch{return {lossless:false,source:row.source};}
 if(!observedAt||!version)return {lossless:false,source:row.source};
 return {lossless:true,source:row.source,value:row.value.trim(),sourceVersion:version,provenance,observedAt};
}

// The projection decision. `match`: the stored row already is the resolver output (an owner or reviewed row equal in value, or an automatic row equal in every column but its clock).
// `write`: the row is absent, not protected, or a stale owner projection, and differs. `held`: the resolver output cannot be produced under the strong() guard without replacing
// a protected row that differs (a conflicting owner input, a reviewed or owner row of another value, a reviewed row without a value): nothing is written, no review decision is manufactured.
export function projectionOf(snapshot,token,write,at,id,policy){
 const stored=snapshot.dimensions.localization;
 const projected=isOwnerProjection(stored);
 // The stored owner projection is never an input and never protected: the resolver sees the row as absent.
 const row=projected?null:stored;
 const view=projected?{...snapshot,dimensions:{...snapshot.dimensions,localization:null}}:snapshot;
 const owners=[...new Set(token.values.map(item=>item.value))];
 if(owners.length>1)return {kind:'held',reason:'owner_conflict',effective:{value:null,tier:'owner_conflict',source:null}};
 const wanted=(state,effective)=>({kind:'write',effective,params:ROW.params(id,state)});
 if(owners.length){
  const value=owners[0],effective={value,tier:'owner',source:'owner'};
  if(projected&&stored.value===value)return {kind:'match',effective};
  if(ROW.strong(row))return row.value===value?{kind:'match',effective}:{kind:'held',reason:'protected_row_differs',effective};
  const latest=token.values.map(item=>item.at).filter(Boolean).sort().at(-1)||at;
  const entries=token.rows.map(item=>item.sourceKey).sort();
  return wanted({dimension:'localization',status:'reviewed',source:'owner',sourceVersion:'owner_review',provenance:{authority:'owner',projection:OWNER_PROJECTION,entries},value,updatedAt:latest,attempts:0,nextAction:'keep_reviewed'},effective);
 }
 const resolved=ROW.effective(view,write,policy),effective={value:resolved.value??null,tier:resolved.tier,source:resolved.source??null};
 if(resolved.tier==='owner'||resolved.tier==='reviewed')return {kind:'match',effective};
 if(resolved.tier==='none')return projected?{kind:'held',reason:'owner_projection_without_input',effective}:{kind:'match',effective};
 if(ROW.strong(row))return {kind:'held',reason:'protected_row_differs',effective};
 const state={dimension:'localization',status:'provisional',source:resolved.source,sourceVersion:resolved.sourceVersion??null,provenance:resolved.provenance??null,value:resolved.value,updatedAt:resolved.at||at,attempts:0,nextAction:'none'};
 const params=ROW.params(id,state);
 return !projected&&ROW.same(row,params)?{kind:'match',effective}:{kind:'write',effective,params};
}

// PURE. snapshot: readFilmSnapshot's result; token: readOwnerReviewToken's result; input: {id, at, requestId, sources:[{source,value,sourceVersion,provenance?,observedAt}], inputs}
// (`inputs` is projectionInputs as the producer planned it). Returns {state, statements, changes, skipped, effective, held?}:
//   exact  every incoming source is stored with THIS request id and the stored row equals the resolver output: the only positive readback proof;
//   write  statements to run (source rows and/or the projection row);
//   superseded  a newer observation of an incoming source is stored, or nothing of this request is left to write: never a proof, never a projection-only repair;
//   held   the projection cannot be produced under the guard (see projectionOf): nothing is written, never a proof;
//   moved  a resolver input changed since the producer planned it and this request has not committed: the caller replans.
export function planFilmLocalizationProjection(snapshot,token,input){
 const id=fenced.filmId(input?.id),at=fenced.text(input.at),requestId=fenced.text(input.requestId);
 if(!plain(token)||!Array.isArray(token.values)||!plain(input.inputs))throw failed('film_person_invalid');
 if(snapshot.redirect)throw failed('film_person_redirect');
 // AIR-1195 / ADR 0311: nothing is written for a removed Film (neither a source row nor the projection); its stored values stay.
 if(Number(snapshot.film?.live)===0)return {id,changes:[],skipped:[],effective:null,statements:[],state:'held',held:{reason:'film_removed'}};
 // AIR-935 P1.1: the policy this plan runs under is the ONE the stored resolver inputs name (`inputs.resolver`; a historical input without it is fixed order). It is resolved and validated BEFORE the
 // exact, moved, write and readback branches, so no branch (the exact replay included) can accept an input bound to another policy: an unknown identity fails closed, and a known identity other
 // than the policy the caller runs under (`input.policy`, else the active policy) is `superseded`: never a proof, never executed under a different policy.
 const bound=input.inputs.resolver===undefined?FILM_TITLE_POLICY:filmTitlePolicyOfIdentity(input.inputs.resolver);
 if(!bound)throw failed('localization_invalid');
 const running=input.policy??ACTIVE_FILM_TITLE_POLICY;
 if(bound!==running)return {id,changes:[],skipped:[],effective:null,statements:[],state:'superseded',reason:'policy_superseded',policy:bound};
 const {write,skipped,replays,stale}=projectionSources(input.sources,requestId,snapshot.sources);
 const projection=projectionOf(snapshot,token,write,at,id,bound);
 const base={id,changes:[],skipped,effective:projection.effective,statements:[],policy:bound};
 const exact=replays.length===input.sources.length&&projection.kind==='match';
 if(exact)return {...base,state:'exact'};
 if(canonicalJson(projectionInputs(snapshot,token,input.sources,bound))!==canonicalJson(input.inputs))return {...base,state:'moved'};
 // A write always carries at least one source row of THIS request. A superseded source (a newer observation of the same source is stored) or a request with nothing of its own to
 // write is never a license to repair a different projection under this identity: that is a projection-only operation with its own binding (AIR-663).
 if(stale.length||!write.length)return {...base,state:'superseded'};
 if(projection.kind==='held')return {...base,state:'held',held:{reason:projection.reason}};
 const statements=[],changes=[];
 // A write over the stored row must not lose a legacy resolver candidate: record it in this batch, or hold when it cannot be recorded losslessly.
 const legacy=projection.kind==='write'?legacyCandidate(snapshot,new Set(input.sources.map(item=>item.source))):null;
 if(legacy&&!legacy.lossless)return {...base,state:'held',held:{reason:'legacy_candidate_not_preservable'}};
 if(legacy){statements.push([ROW.legacySourceInsert,[id,legacy.source,legacy.value,legacy.sourceVersion,legacy.provenance,requestId,legacy.observedAt,at]]);changes.push('source:'+legacy.source+':preserved');}
 for(const item of write){statements.push([ROW.sourceUpsert,[id,item.source,item.value,item.sourceVersion,JSON.stringify(item.provenance??null),requestId,item.observedAt,at]]);changes.push('source:'+item.source);}
 if(projection.kind==='write'){statements.push([PROJECTION_UPSERT,projection.params]);changes.push('dimension:localization');}
 if(statements.length+ownerTokenStatements(token).length+6>MUTATION_STATEMENT_CAP)throw failed('film_person_bounded');
 // The localization rows this write adds, for the search index unit of the same batch (AIR-808 S3.2c): the source rows (the legacy candidate recorded losslessly included) and the projection row.
 const sources=write.map(item=>({source:item.source,value:item.value,sourceVersion:item.sourceVersion,provenance:item.provenance,observedAt:item.observedAt}));
 if(legacy)sources.push({source:legacy.source,value:legacy.value,sourceVersion:legacy.sourceVersion,provenanceJson:legacy.provenance,observedAt:legacy.observedAt});
 return {...base,state:'write',statements,changes,localization:{sources,...(projection.kind==='write'?{dimension:ROW.row(projection.params)}:{})}};
}

// The source witness of a Discovery admission observation: {kind:'discovery_admission', tmdbId, generation, value, observedAt}. Validated here; the SQL is fixed text with bound parameters.
export function witnessOf(witness){
 if(witness===undefined||witness===null)return null;
 const text=value=>typeof value==='string'&&value.length>0&&value.length<=512;
 if(!plain(witness)||witness.kind!=='discovery_admission'||!/^[1-9]\d{0,11}$/.test(String(witness.tmdbId??''))||!Number.isSafeInteger(witness.generation)||!text(witness.value)||!text(witness.observedAt)||!text(witness.canonicalIdentity)||!(witness.observationKey===null||text(witness.observationKey))||!text(witness.title))throw failed('film_person_invalid');
 return {kind:witness.kind,tmdbId:String(witness.tmdbId),generation:witness.generation,value:witness.value,observedAt:witness.observedAt,canonicalIdentity:witness.canonicalIdentity,observationKey:witness.observationKey,title:witness.title};
}
// The fence binds the WHOLE proof identity the writer saw, not only its generation: the admission identity (canonical identity, observation key, stored title) and the proof (source, language, explicit basis, value, observation time). Every writer that changes
// the proof (`upsertAdmissions`, `replaceCatalog`) writes a NEW generation, `supersedeAdmissions` and the owner exclusion leave the `current` state; only the poster update keeps the generation and it rewrites `$.poster` alone, so nothing else can differ under one generation.
const witnessStatement=(witness,id)=>[fenced.assertSql("EXISTS (SELECT 1 FROM discovery_admission WHERE media_kind='movie' AND tmdb_id=? AND state='current' AND generation=? AND canonical_identity=? AND observation_key IS ? AND json_extract(payload_json,'$.title')=? AND json_extract(payload_json,'$.titleSource.source')='tmdb' AND json_extract(payload_json,'$.titleSource.language')='ru' AND json_extract(payload_json,'$.titleSource.languageBasis')='explicit' AND json_extract(payload_json,'$.titleSource.languageValue')=? AND json_extract(payload_json,'$.titleSource.observedAt')=?) AND EXISTS (SELECT 1 FROM film_external_id WHERE film_id=? AND scheme='tmdb' AND value=? AND trusted=1 AND conflicting=0)"),[witness.tmdbId,witness.generation,witness.canonicalIdentity,witness.observationKey,witness.title,witness.value,witness.observedAt,id,witness.tmdbId]];
// The fenced projection write. Refuses before the database unless the Film/Person marker is open, the owner-review domain is D1-authoritative and the Film exists
// directly (never created here, never a redirect). A call with nothing to write opens no batch. Named refusals: `localization_inputs_moved` (a resolver input changed since the
// plan: replan, retryable), `localization_owner_moved` (the owner-review token was lost between plan and commit: replan), `film_person_revision_conflict` (the Film CAS).
// A `held` projection writes NOTHING (neither a source row nor the projection) and returns {written:false, held:true, reason}.
// input: {id, expectedRevision, at, requestId, sources, inputs, receiptMark?}
export async function writeFilmLocalizationProjection(env,input){
 const id=fenced.filmId(input?.id),expected=fenced.revisionOf(input.expectedRevision),at=fenced.text(input.at);
 fenced.text(input.requestId);
 const tail=fenced.receiptTail(input.receiptMark,{kind:'film',id});
 const gate=fenced.bindProducerFence(env,assertWritable(await readAuthority(env)));
 const snapshot=await readFilmSnapshot(env,id);
 if(snapshot.redirect)throw failed('film_person_redirect');
 if(!snapshot.film)throw failed('film_person_precondition');
 const token=await readOwnerReviewToken(env,id);
 const plan=planFilmLocalizationProjection(snapshot,token,input);
 if(plan.state==='moved')throw failed('localization_inputs_moved');
 if(plan.state==='held')return {id,revision:snapshot.revision,written:false,held:true,reason:plan.held.reason,skipped:plan.skipped,effective:plan.effective};
 if(plan.state!=='write')return {id,revision:snapshot.revision,written:false,reason:plan.state==='exact'?'unchanged':'superseded',skipped:plan.skipped,effective:plan.effective};
 const entities=[{kind:'film',id,expected}];
 const statements=fenced.head(gate,entities);
 statements.push([fenced.assertSql('EXISTS (SELECT 1 FROM film WHERE id=?) AND NOT EXISTS (SELECT 1 FROM film_redirect WHERE from_id=?)'),[id,id]]);
 statements.push(...ownerTokenStatements(token));
 // AIR-721: an optional SOURCE WITNESS fences the observation this write publishes. The batch refuses (`film_person_precondition`, retryable, replan decides) unless, at commit time, the committed Discovery admission
 // is still the CURRENT row of that generation carrying exactly this proven value and observation time, and the Film still holds the trusted, non-conflicting tmdb claim of the admission. Nothing else about the batch changes.
 const witness=witnessOf(input.witness);
 if(witness)statements.push(witnessStatement(witness,id));
 statements.push(...plan.statements);
 // AIR-808 S3.2c: the effective title can change with the rows written here, so the derived search index unit is replaced in THIS batch. The owner evidence it consumes is the token
 // above, already proved by the predicates of this batch (no second read, no second proof). Inert while the maintenance gate is closed or the index tables are absent.
 const index=await planFilmSearchIndexUnit(env,{id,assertSql:fenced.assertSql,token,localization:plan.localization,policy:plan.policy});
 statements.push([fenced.BUMP,['film',id,at]]);
 try{await fenced.commit(env,gate,statements,entities,tail,index?index.statements:[]);}
 catch(error){
  if(error?.code==='film_person_precondition'){
   let again=null;
   try{again=await readOwnerReviewToken(env,id);}catch{throw failed('localization_owner_moved',error);}
   if(again.digest!==token.digest)throw failed('localization_owner_moved',error);
  }
  throw error;
 }
 return {id,revision:expected+1,written:true,changes:plan.changes,skipped:plan.skipped,effective:plan.effective};
}

// Read-only. The state of the projection against D1 NOW, for the readback and the revalidation of the projection-aware receipt: {state, revision} with the states of
// planFilmLocalizationProjection, or `absent` for a Film that is missing or a redirect. Only `exact` proves this request's effect.
export async function filmLocalizationProjectionState(env,input){
 const snapshot=await readFilmSnapshot(env,input.id);
 if(snapshot.redirect||!snapshot.film)return {state:'absent',revision:snapshot.revision};
 const token=await readOwnerReviewToken(env,input.id);
 const plan=planFilmLocalizationProjection(snapshot,token,input);
 return {state:plan.state,reason:plan.held?.reason??null,revision:snapshot.revision};
}
