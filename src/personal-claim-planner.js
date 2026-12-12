// AIR-842 (ADR 0246 node I6a, decision 6.3/14). The DORMANT relational exit of the canonical Letterboxd claim planner: the same proof the live
// planner module (deliberately UNCHANGED here) makes for a trusted `letterboxd` claim of an existing Film, with the ratings-side evidence replaced
// by the Stage A relations —
//   * the Film/Person authority gate is REUSED unchanged (`readAuthority`: `d1`/`open`, rechecked at return, its generation carried on a pass —
//     ADR 0246 replaces the Ratings-side proof and pin, not the Film authority contract; an `already` pass is a no-write result the writer cannot
//     rescue, so this gate is never skipped), and
//   * the legacy alias link is read from `personal_lineage` (`lb-<lid>` and `tmdb-<n>` naming ONE Film) plus the verified-pair evidence below,
//     never from the `ratings_view` projection and never from the documents link index, and
//   * the Film side is read from the verified Film claims (`film_external_id`, trusted and non-conflicting), exactly as the live planner reads it.
// Lineage alone is NOT pair evidence (ADR 0246 decision 2 calls it a historical reference; ADR 0241 decision 4 preserves already-written inferred
// links/marks AS lineage and forbids their use as claim proof), and neither is a Personal attribution status: settling a source observation changes
// DATA OWNERSHIP inside Personal, it creates no Film-domain identity evidence. The accepted reconciliation invariant therefore has two halves, both
// required: lineage + the verified TMDB claim establish WHICH Film the pair names, and the Film-domain pair proof — read through the ONE existing
// ledger reduction (`readClaimLedgerDecision`: an eligible in-force positive proof of `same_work(lid, tmdb)` with no veto) — establishes that the
// pair itself was verified. A historical inferred pair has the lineage and the TMDB claim but no eligible pair proof, so it fails closed
// unless the Film domain accepted it by the versioned rule `historical_inferred_v1` (ADR 0255 decision 4: `acceptedHistorical`, read through the one combined `identityAccepted`
// expression and asserted by the one combined guard); otherwise it stays `lid_pair_unverified` (`lid_pair_unverified`; a ledger veto keeps its own typed verdict: refuted is `conflict`, restricted/unresolved is `not_proved`) and never becomes
// a trusted claim; its lineage and its facts stay preserved history, and its Personal attribution stays history too — it is not an additional proof
// requirement when the pair is positively verified in the ledger. An already-trusted lid claim on the Film is its own evidence (`already`, as in
// the live planner). There is no resolver: nothing here derives a Film from an alias spelling or a title, and no upstream call is made.
// Nothing in the Worker imports this module (the acceptance tests prove the bundle holds none of it), it writes nothing. This is the exit ADR 0246
// decision 6.3 names for the claim planner; the marker routing that would one day call it instead of the live planner is I2's, and the writer it
// would feed exists only after Stage A — no activation here. The compat generation bump of decision 6.3 is NOT pinned by this planner: that is
// the exit. The live planner keeps pinning it until the Stage A flip routes planning here, and the bump retires with its last consumer (I6b).
//
// The returned guards fit the REAL writer: `canonical-mutations.js` `guardsOf` refuses more than 12 conditions in one claim batch, and the
// backfill contributes three caller pins (Film/Person generation, ratings generation, publication) on top of the planner's. This planner therefore
// returns NINE guards: the stage assertion, both lineage rows, the eligible pair proof and the absence of a ledger veto travel as ONE combined
// predicate (the batch asserts it atomically inside the same fence), and the remaining eight are the live planner's Film-side conditions. Nine
// plus the backfill's three is exactly the cap, with no check dropped and no cap raised. The pair proof inside the combined predicate is composed
// from the ledger module's own guard builders, so the reduction SQL is written once, there.
//
// Contract: docs/reference/domain/film-person.md (trusted Letterboxd claim), docs/reference/integrations/letterboxd-user-facts.md (relational
// Personal facts). The verdict vocabulary (`pass`/`conflict`/`not_proved`) and every Film-side reason are the live planner's, preserved verbatim
// so a caller can swap planners behind the marker without reclassification; the new typed reasons are `lineage_absent`, `lineage_conflict`,
// `lineage_claim_mismatch`, `lid_pair_unverified` (no eligible pair proof — ledger absent, withdrawn or never verified), plus the ledger veto's
// own reasons carried verbatim (`identity_evidence_refuted`, `identity_evidence_restricted`, `identity_evidence_unresolved`).
import {database,failed,many,one,readAuthority} from './film-person-authority.js';
import {PersonalFactsError,STAGE_OPEN_SQL,markerState} from './personal-facts.js';
import {claimLedgerAcceptedPairStatement,readAcceptedPairDecision} from './claim-ledger-veto.js';

export const RELATIONAL_CLAIM_VERDICTS=Object.freeze(['pass','conflict','not_proved']);
// The most conditions one fenced claim batch may carry (`canonical-mutations.js` guardsOf). The planner's own count plus the backfill caller's
// three pins must fit it — asserted in the fixtures against the real shapes.
export const RELATIONAL_CLAIM_GUARD_CAP=12;
const LID=/^[A-Za-z0-9_-]{1,80}$/;
const TMDB=/^[1-9]\d{0,11}$/;
// The retirement rule, word for word the live planner's (a current 'retire' decision named by no restore).
const RETIRED_SQL="SELECT 1 AS hit FROM tmdb_retirement_decision r WHERE r.movie_id=? AND r.kind='retire' AND NOT EXISTS (SELECT 1 FROM tmdb_retirement_decision s WHERE s.supersedes_seq=r.seq) LIMIT 1";
const NO_TABLE=/no such table|no such column/i;
const isOwn=row=>Number(row.trusted)===1&&Number(row.conflicting)===0;
const verdict=(state,reason,extra={})=>({verdict:state,reason,...extra});
// The legacy keys of the pair, the only spellings `personal_lineage` records (ADR 0246 decision 2). Built here for the lookup; a key is never
// turned INTO a Film — only a stored lineage row does that.
export const relationalLegacyKeys=({lid,tmdb})=>({lidKey:'lb-'+lid,tmdbKey:'tmdb-'+tmdb});

async function stageMarker(db){
 let row;
 try{row=await one(db,'SELECT stage,state,generation,flip_generation FROM personal_stage WHERE stage=?',['A']);}
 catch(error){
  // A schema without the staged tables is the proven inert state of the whole Personal domain (AIR-836): fail closed typed, never a verdict
  // invented from the legacy store.
  if(NO_TABLE.test(String(error?.cause?.message??error?.message??error)))throw new PersonalFactsError('stage_not_open','schema_absent',error);
  throw failed('film_person_unavailable',error);
 }
 const marker=markerState(row);
 if(!marker.open)throw new PersonalFactsError(marker.reason,marker.detail);
 return marker;
}

// Read-only. Mirrors the live planner's result shape, with `stageGeneration` (the Personal Stage A generation the proof was read at) beside the
// live `generation` (the Film/Person marker generation a pass carries), and `guards` in the same `{sql, params}` boolean-condition shape the live
// planner returns: the conditions a future fenced claim batch asserts inside itself. The guards pin the stage marker, both lineage rows, the
// eligible pair proof with no ledger veto and every Film-side fact the proof read — and deliberately NONE of `ratings_domain_authority`/
// `ratings_view`: a concurrent legacy write moving the compat generation does not refuse this planner, while a moved lineage row, a withdrawn or
// refuted pair proof, a moved claim or a moved stage marker refuses the batch whole.
// Typed infrastructure failures THROW (a held Film/Person authority, a closed or absent stage, a read error) and are never a verdict — the live
// planner's rule, kept for BOTH gates.
export async function planRelationalLetterboxdClaim(env,{lid,tmdb}={}){
 const l=typeof lid==='string'?lid:'',t=typeof tmdb==='string'||typeof tmdb==='number'?String(tmdb):'';
 if(!LID.test(l)||l.startsWith('tmdb_')||!TMDB.test(t))return verdict('not_proved','invalid_input',{lid:l||null,tmdb:t||null});
 // 0. The Film/Person authority gate, reused unchanged from the live planner: it must be `d1`/`open` to plan at all (held/unreadable throw), and
 // its generation is rechecked at return below. This applies to `already` too — a pass that writes nothing still asserts a served authority.
 const gate=await readAuthority(env);
 if(gate.state!=='open')throw failed('film_person_not_open');
 const db=database(env);
 if(!db||typeof db.prepare!=='function')throw failed('film_person_unavailable');
 const out=(state,reason,extra)=>verdict(state,reason,{lid:l,tmdb:t,...extra});
 const done=async result=>{
  // Both generations are re-read at the end (the live planner's end-to-end rechecks, on the two markers this planner pins): a held or reopened
  // Film authority, or a flipped/held/reopened Personal stage, between the first read and now refuses the whole proof instead of answering from
  // a torn snapshot.
  const again=await readAuthority(env);
  if(again.state!=='open'||again.generation!==gate.generation)throw failed('film_person_generation_moved');
  const stageAgain=await stageMarker(db);
  if(stageAgain.generation!==result.stageGeneration)throw new PersonalFactsError('marker_generation_moved');
  return result;
 };
 try{
  const stage=await stageMarker(db);
  const base={stageGeneration:stage.generation};
  const {lidKey,tmdbKey}=relationalLegacyKeys({lid:l,tmdb:t});
  // 1. Lineage: BOTH legacy keys, naming ONE Film. One absent key proves nothing (a Film can be fully claimed and still have no lineage — that is
  // `not_proved`, never a resolution by spelling); two keys naming different Films is a conflict no claim can cure.
  const lineage=await many(db,'SELECT legacy_key,film_id FROM personal_lineage WHERE legacy_key IN (?,?)',[lidKey,tmdbKey]);
  const byKey=new Map(lineage.map(row=>[row.legacy_key,row.film_id]));
  if(!byKey.has(lidKey)||!byKey.has(tmdbKey))return await done(out('not_proved','lineage_absent',base));
  if(byKey.get(lidKey)!==byKey.get(tmdbKey))return await done(out('conflict','lineage_conflict',base));
  const lineageFilm=byKey.get(lidKey);
  // 2. Canonical TMDB ownership of that movie id (the live planner's step 3, unchanged).
  const movie=await many(db,"SELECT film_id,trusted,conflicting FROM film_external_id WHERE scheme='tmdb' AND value=?",[t]);
  if(!movie.length)return await done(out('not_proved','film_absent',base));
  const owner=movie.find(isOwn)?.film_id??null;
  if(!owner||movie.some(row=>!(isOwn(row)&&row.film_id===owner)))return await done(out('conflict','tmdb_claim_not_unique_trusted',base));
  // Lineage and the verified claim must name the same Film: either side alone is not proof of the pair.
  if(owner!==lineageFilm)return await done(out('conflict','lineage_claim_mismatch',{...base,filmId:owner,lineageFilmId:lineageFilm}));
  const film=await one(db,'SELECT id,canonical_identity FROM film WHERE id=?',[owner]);
  if(!film)return await done(out('conflict','film_row_missing',{...base,filmId:owner}));
  // The Film's own recorded identity must be this movie (or none): another one makes the reader answer `conflict` after the write.
  if(film.canonical_identity!=null&&film.canonical_identity!=='tmdb:'+t)return await done(out('conflict','canonical_identity_mismatch',{...base,filmId:owner}));
  if(await one(db,'SELECT 1 AS hit FROM film_redirect WHERE from_id=? LIMIT 1',[owner]))return await done(out('conflict','film_redirected',{...base,filmId:owner}));
  if(await one(db,RETIRED_SQL,[t]))return await done(out('conflict','tmdb_retired',{...base,filmId:owner}));
  // 3. The lid and the Film hold no competing claim (the live planner's step 4, unchanged).
  const lidClaims=await many(db,"SELECT film_id,trusted,conflicting FROM film_external_id WHERE scheme='letterboxd' AND value=?",[l]);
  const own=await many(db,"SELECT scheme,value,trusted,conflicting FROM film_external_id WHERE film_id=? AND scheme IN ('tmdb','letterboxd')",[owner]);
  if(lidClaims.some(row=>row.film_id!==owner))return await done(out('conflict','lid_claimed_elsewhere',{...base,filmId:owner}));
  if(own.some(row=>!isOwn(row)))return await done(out('conflict','film_has_untrusted_claim',{...base,filmId:owner}));
  if(own.filter(row=>row.scheme==='tmdb').length!==1)return await done(out('conflict','film_has_other_tmdb_claim',{...base,filmId:owner}));
  const lids=own.filter(row=>row.scheme==='letterboxd').map(row=>String(row.value));
  if(lids.some(value=>value!==l))return await done(out('conflict','film_has_other_lid',{...base,filmId:owner}));
  // An existing trusted lid claim on this Film is the verified evidence itself (`already`, no write — and still behind both gates above).
  if(lids.length)return await done(out('pass','already',{...base,generation:gate.generation,filmId:owner,already:true}));
  // 4. Accepted-pair evidence (the P1.2 invariant, amended by ADR 0255 decision 4): the Film-domain ledger reduction for this exact pair — ONE statement returning the default veto, the identity-mode veto, the eligible
  // upstream proof, acceptedHistorical and the ONE combined identity expression, so no append between two reads can split the verdict. The pair is accepted when `identityAccepted`:
  // (eligible AND no veto) OR (acceptedHistorical AND no disallowed veto). A disallowed veto keeps its typed verdict (refuted is a conflict; restricted/unresolved is not proved); a pair accepted by neither stays
  // `lid_pair_unverified`. Personal attribution is deliberately NOT consulted here: it is data ownership, not pair proof, and is neither required nor sufficient. Admission completion is NOT this reader (it keeps upstream `eligible`).
  const decision=await readAcceptedPairDecision(db,{lid:l,tmdb:t});
  if(decision.identityVeto)return await done(out(decision.identityVeto.verdict,decision.identityVeto.reason,{...base,filmId:owner}));
  if(!decision.identityAccepted)return await done(out('not_proved','lid_pair_unverified',{...base,filmId:owner}));
  // The recursive ledger reduction is NOT nested in a guard (D1's expression-depth limit is 100, ADR 0255 / AIR-826): it travels as a hoisted `statements` entry the writer runs in the same batch.
  const statements=[claimLedgerAcceptedPairStatement(l,t)];
  const guards=[
   {sql:STAGE_OPEN_SQL+" AND EXISTS (SELECT 1 FROM personal_lineage WHERE legacy_key=? AND film_id=?) AND EXISTS (SELECT 1 FROM personal_lineage WHERE legacy_key=? AND film_id=?)",
    params:['A',stage.generation,lidKey,owner,tmdbKey,owner]},
   {sql:"NOT EXISTS (SELECT 1 FROM tmdb_retirement_decision r WHERE r.movie_id=? AND r.kind='retire' AND NOT EXISTS (SELECT 1 FROM tmdb_retirement_decision s WHERE s.supersedes_seq=r.seq))",params:[t]},
   {sql:"NOT EXISTS (SELECT 1 FROM film_external_id WHERE scheme='letterboxd' AND value=? AND film_id<>?)",params:[l,owner]},
   {sql:"NOT EXISTS (SELECT 1 FROM film_external_id WHERE scheme='tmdb' AND value=? AND NOT (film_id=? AND trusted=1 AND conflicting=0))",params:[t,owner]},
   {sql:"EXISTS (SELECT 1 FROM film_external_id WHERE film_id=? AND scheme='tmdb' AND value=? AND trusted=1 AND conflicting=0)",params:[owner,t]},
   {sql:"(SELECT COUNT(*) FROM film_external_id WHERE film_id=? AND scheme='tmdb')=1",params:[owner]},
   {sql:"NOT EXISTS (SELECT 1 FROM film_external_id WHERE film_id=? AND scheme IN ('tmdb','letterboxd') AND NOT (trusted=1 AND conflicting=0))",params:[owner]},
   {sql:"(SELECT COUNT(*) FROM film_external_id WHERE film_id=? AND scheme='letterboxd')=0",params:[owner]},
   {sql:"COALESCE((SELECT canonical_identity FROM film WHERE id=?),?)=?",params:[owner,'tmdb:'+t,'tmdb:'+t]},
  ];
  return await done(out('pass','proved',{...base,generation:gate.generation,filmId:owner,already:false,lineage:{lidKey,tmdbKey,filmId:owner},guards,statements}));
 }catch(error){
  if(error instanceof PersonalFactsError)throw error;
  if(error?.code)throw error;
  throw failed('film_person_unavailable',error);
 }
}
