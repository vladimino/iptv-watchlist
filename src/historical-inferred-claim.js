// ADR 0255 (Accepted, option A, 12 December 2026), card H1 (AIR-930): the DORMANT Film-owned planner, writer and correction of the versioned rule `historical_inferred_v1`.
// Nothing in the Worker imports this module; no route, Workflow, cron or producer calls it; merging it authorizes NO production read or write. The offline operator that drives it for H2 (dry run) and H3 (owner-gated apply) is
// `scripts/historical-inferred-runner.mjs`; the contract is docs/runbooks/historical-inferred-claims.md.
//
// WHAT IT DOES. For ONE pair of the pinned historical cohort (a stored legacy inferred pair `{letterboxd: A, tmdb: n}` of the ORIGINAL pre-ADR freeze) it decides, at write time and from stored data only, whether the existing canonical Film that owns the
// trusted `tmdb` claim `n` may also receive the trusted `letterboxd` claim `A`. The stored `inferred` mark is an input that finds the candidate, never proof of a predicate (ADR 0255 decision 2). The verdict is typed (`pass`, `conflict`, `not_proved`) per ADR 0184
// decision 3; only `pass` writes. It never creates a Film, never admits anything, never calls upstream, never re-checks upstream and is not available to a live admission, Discovery or any TMDB-first input.
//
// THE TWO BASES, reported per pair and never mixed: `recomputed` when the retained original export name and year AND the Film's stored original title and year are all available, consistent, and the pair is the only candidate; otherwise `persisted_basis`, where the
// persisted matcher provenance of the exact pair stands for the title, year and uniqueness predicates. The rule NEVER falls back to `persisted_basis` when an available raw input CONTRADICTS the match: that pair is a `conflict` (ADR 0255 "basis rules"). A missing raw
// name or year is not a contradiction and is never required under `persisted_basis`.
//
// WHAT IS WRITTEN. ONE existing fenced receipted `film_external_ids` unit (`addOnly`), ONE batch: the guards (the negative, current-identity predicates, asserted BEFORE any insert), the trusted `letterboxd` claim with provenance
// `{source: historical_inferred, rule: historical_inferred_v1, tmdb: n, adr: 255, basis, evidenceKey}`, the ONE accepted-inference evidence row (live `asserts`, route `letterboxd_export_import`, method `title_year`, scope the literal rule id, root the SHA-256 of the
// basis-specific canonical payload) and, AFTER the inserts, the final POSITIVE assertion that the ledger now reads `acceptedHistorical`. The marker generation, the Film revision CAS and the applied receipt are the unit's own. No second resolver, queue, schema or flag.
//
// CORRECTION (decision 7). An explicit, owner-gated, fenced action pinned to the exact claim and its provenance: the claim is REMOVED by the existing non-`addOnly` removal and a SCOPED refutation withdraws exactly the accepted-inference row, in ONE batch; every evidence row
// is retained. When an independent authoritative proof of the same pair stands, only the accepted-inference row is withdrawn and the claim is left. Reattachment of the exact retired pair is refused by predicate 5.
import {database,failed,many,one,readAuthority} from './film-person-authority.js';
import {digestOf} from './canonical-receipts.js';
import {fenced} from './canonical-mutations.js';
import {applyFilmExternalIds} from './canonical-film-external-ids-producer.js';
import {proveFilmSide} from './canonical-letterboxd-claim.js';
import {HISTORICAL_INFERRED_RULE,claimLedgerAcceptedHistoricalGuard,claimLedgerHistoricalCandidateGuard,readAcceptedPairDecision,readHistoricalPairState} from './claim-ledger-veto.js';
import {evidenceInsertStatement,evidencePropositionCondition,planHistoricalWithdrawal,planIdentityEvidence,recordIdentityEvidence} from './identity-evidence.js';
import {acceptedRowStoredGuard,historicalCompetitionGuard,readEvidenceRow,readHistoricalCompetition} from './historical-inferred-ledger.js';
import {normTitle} from './letterboxd-match.js';

export {HISTORICAL_INFERRED_RULE};
export const HISTORICAL_INFERRED_ORIGIN='historical_inferred_claim';
export const HISTORICAL_CORRECTION_ORIGIN='historical_inferred_correction';
export const HISTORICAL_PROVENANCE_SOURCE='historical_inferred';
export const HISTORICAL_ADR='255';
export const COHORT_MARK_BASIS='original_title_exact_year_unique';
export const BASES=Object.freeze(['recomputed','persisted_basis']);
export const VERDICTS=Object.freeze(['pass','conflict','not_proved']);
// The most caller-side extra pins one claim batch may carry: the unit's batch asserts at most 12 conditions (`canonical-mutations.js` guardsOf); this planner contributes nine.
export const HISTORICAL_GUARD_COUNT=9;
export const HISTORICAL_EXTRA_GUARD_CAP=3;
// One operator run is bounded: a larger cohort is processed in several runs and the remainder is reported, never dropped (ADR 0255 / AIR-930: no silent cap).
export const HISTORICAL_RUN_CAP=12;

// ---- the rule as a named, versioned, immutable artifact (decision 2): a changed predicate is `historical_inferred_v2`, never an edit of this text ----
export const RULE_SPEC=Object.freeze({
 rule:HISTORICAL_INFERRED_RULE,
 adr:255,
 predicates:Object.freeze([
  '0 fixed cohort: an entry of the pinned original pre-ADR freeze {basis:original_title_exact_year_unique, sourceRef:sha256, letterboxd:A, tmdb:n}; a later pair or any live inference is never in it',
  '1 the original code A is present in the stored source record; an unknown or unproved code is not_proved',
  '2 recomputed (retained raw name and year and the Film original title and year all available, normalized name equal, year exact, n the only candidate) or persisted_basis (the persisted matcher provenance of the exact pair); an available raw input that contradicts the match is a conflict, never a fallback',
  '3 n is a movie (never a TV id) and its Film holds exactly one trusted tmdb claim for n',
  '4 the Film holds one trusted letterboxd value or none and no different one; A is claimed by no other Film; no other export code claims n; no stored link joins n to another Letterboxd id or A to another TMDB movie',
  '5 no ledger veto or revocation for (A,n) or either side (the inference-only restricts/title_year_search row is not a veto), no contradicting evidence, no owner-action row, and the exact pair has no retired accepted-inference row',
  '6 the Film/Person marker is d1/open and neither generation moved during the read; the Film revision is unchanged at commit',
 ]),
});
// The pin of the predicate source: a different text is a different rule.
export const ruleDigest=()=>digestOf(RULE_SPEC);

const LID=/^[A-Za-z0-9_-]{1,80}$/;
const TMDB=/^[1-9]\d{0,11}$/;
const HEX64=/^[0-9a-f]{64}$/;
const REF=/^[\x21-\x7e]{1,200}$/;
const ISO=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
const plain=value=>!!value&&typeof value==='object'&&!Array.isArray(value);
const isOwn=row=>Number(row.trusted)===1&&Number(row.conflicting)===0;
const verdict=(state,reason,extra={})=>({verdict:state,reason,...extra});

// ---- the cohort entry and the pin (private inputs: they come from the pinned freeze and never travel to GitHub) ----
// input: {letterboxd:A, tmdb:n, kind:'inferred', basis:'original_title_exact_year_unique', sourceRef:<export sha256>, recordRef:<stored record reference>, tmdbType?:'movie'|'tv', raw?:{name, year}}.
// -> {ok:true, entry} | {ok:false, verdict, reason}. A mark that is not an inferred, validated, exact-pair mark is not in the cohort; an unknown original code is `original_code_unknown`.
export function normalizeCohortEntry(input){
 const bad=(state,reason)=>({ok:false,verdict:state,reason});
 if(!plain(input))return bad('not_proved','invalid_input');
 const lid=typeof input.letterboxd==='string'?input.letterboxd.trim():'';
 if(!lid)return bad('not_proved','original_code_unknown');
 const tmdb=typeof input.tmdb==='string'||typeof input.tmdb==='number'?String(input.tmdb):'';
 if(!LID.test(lid)||lid.startsWith('tmdb_')||!TMDB.test(tmdb))return bad('not_proved','invalid_input');
 if(input.kind!=='inferred'||input.basis!==COHORT_MARK_BASIS)return bad('not_proved','not_in_cohort');
 if(typeof input.sourceRef!=='string'||!HEX64.test(input.sourceRef))return bad('not_proved','mark_invalid');
 if(typeof input.recordRef!=='string'||!REF.test(input.recordRef))return bad('not_proved','record_ref_invalid');
 const tmdbType=input.tmdbType===undefined?'movie':input.tmdbType;
 if(tmdbType!=='movie'&&tmdbType!=='tv')return bad('not_proved','invalid_input');
 let raw=null;
 if(input.raw!==undefined&&input.raw!==null){
  // A present raw that is not {name: string, year: integer} is damaged data, never an absent one and never a contradiction.
  if(!plain(input.raw)||(input.raw.name!==undefined&&input.raw.name!==null&&typeof input.raw.name!=='string')||(input.raw.year!==undefined&&input.raw.year!==null&&!Number.isInteger(input.raw.year)))return bad('not_proved','raw_malformed');
  const name=typeof input.raw.name==='string'&&input.raw.name.trim()?input.raw.name:null;
  const year=Number.isInteger(input.raw.year)?input.raw.year:null;
  if(name!==null||year!==null)raw={name,year};
 }
 return {ok:true,entry:Object.freeze({letterboxd:lid,tmdb,kind:'inferred',basis:COHORT_MARK_BASIS,sourceRef:input.sourceRef,recordRef:input.recordRef,tmdbType,raw:raw&&Object.freeze(raw)})};
}
// The digest of one entry (it covers the retained raw, so a changed retained input is a different entry) and the digest of the whole cohort (the sorted entry digests): what the pinned freeze records.
export const entryDigest=entry=>digestOf({v:1,letterboxd:entry.letterboxd,tmdb:entry.tmdb,kind:entry.kind,basis:entry.basis,sourceRef:entry.sourceRef,recordRef:entry.recordRef,tmdbType:entry.tmdbType,raw:entry.raw?{name:entry.raw.name,year:entry.raw.year}:null});
export async function cohortDigestOf(entries){
 const digests=[];
 for(const entry of entries)digests.push(await entryDigest(entry));
 digests.sort();
 return digestOf({v:1,rule:HISTORICAL_INFERRED_RULE,entries:digests});
}
// The pin of one run: the ORIGINAL pre-ADR freeze (manifest digest and cutoff), its cohort digest and the rule pin. A pair created after the freeze is never in the cohort.
export async function normalizePin(pin){
 if(!plain(pin)||typeof pin.freezeDigest!=='string'||!HEX64.test(pin.freezeDigest)||typeof pin.cohortDigest!=='string'||!HEX64.test(pin.cohortDigest)||typeof pin.frozenAt!=='string'||!ISO.test(pin.frozenAt)||!Number.isFinite(Date.parse(pin.frozenAt)))return {ok:false,reason:'pin_invalid'};
 const rule=await ruleDigest();
 if(pin.ruleDigest!==rule)return {ok:false,reason:'rule_pin_mismatch'};
 return {ok:true,pin:Object.freeze({freezeDigest:pin.freezeDigest,cohortDigest:pin.cohortDigest,frozenAt:pin.frozenAt,ruleDigest:rule})};
}

// ---- the evidence row and the provenance (decision 3) ----
// The source root of the accepted-inference row: the SHA-256 of the BASIS-SPECIFIC canonical payload. `persisted_basis`: the persisted exact pair, kind, mark basis, export sourceRef, the record reference, the original freeze and cohort digest and the rule pin.
// `recomputed`: the same plus the raw export name and year and the Film's stored original title and year. No private identifier is ever sent to GitHub: only this digest is stored.
export function sourceRootOf({entry,pin,basis,film=null}){
 const payload={v:1,rule:HISTORICAL_INFERRED_RULE,adr:Number(HISTORICAL_ADR),basis,pair:{letterboxd:entry.letterboxd,tmdb:entry.tmdb},mark:{kind:entry.kind,basis:entry.basis,sourceRef:entry.sourceRef},recordRef:entry.recordRef,
  freezeDigest:pin.freezeDigest,cohortDigest:pin.cohortDigest,frozenAt:pin.frozenAt,ruleDigest:pin.ruleDigest,
  ...(basis==='recomputed'?{raw:{name:entry.raw.name,year:entry.raw.year},film:{originalTitle:film.originalTitle,year:film.year}}:{})};
 return digestOf(payload);
}
// `source_ref` records the selected basis and the stored record reference (decision 3).
export const sourceRefOf=({basis,entry})=>basis+':'+entry.recordRef;
const evidenceInputOf=({entry,sourceRoot,sourceRef,observedAt})=>({subject:{kind:'letterboxd_lid',value:entry.letterboxd},relation:'same_work',object:{kind:'tmdb_movie',value:entry.tmdb},polarity:'asserts',route:'letterboxd_export_import',method:'title_year',
 sourceRoot,sourceRef,sourceScope:HISTORICAL_INFERRED_RULE,observedAt,origin:'live'});
export const claimProvenanceOf=({entry,basis,evidenceKey})=>({source:HISTORICAL_PROVENANCE_SOURCE,rule:HISTORICAL_INFERRED_RULE,tmdb:entry.tmdb,adr:Number(HISTORICAL_ADR),basis,evidenceKey});
// The one external id the unit adds (also what an operator recomputes to verify a receipt).
export const claimExternalIdsOf=({entry,basis,evidenceKey})=>[{scheme:'letterboxd',value:entry.letterboxd,trusted:true,conflicting:false,provenance:claimProvenanceOf({entry,basis,evidenceKey})}];

// ---- the film facts the `recomputed` basis reads: the stored original title and year ----
async function filmFacts(db,filmId){
 const row=await one(db,'SELECT f.original_title AS title,(SELECT year FROM film_metadata WHERE film_id=f.id) AS year FROM film f WHERE f.id=?',[filmId]);
 const title=typeof row?.title==='string'&&row.title.trim()?row.title:null;
 const year=row&&row.year!=null&&Number.isInteger(Number(row.year))&&Number(row.year)>0?Number(row.year):null;
 return {originalTitle:title,year};
}

// ---- the planner ----
// Read-only. {verdict, reason, lid, tmdb, basis?, filmId?, already?, generation?, evidenceKey?, sourceRoot?, sourceRef?, guards?, readSet?}. Typed infrastructure failures (a held or unreadable marker, a read error) THROW and are never a verdict.
// `candidates` (optional): async ({name, year}) => [tmdb id, ...] the Films whose stored original title normalizes to `name` with that year (an operator builds it from one bounded read of the catalog). Without it `recomputed` cannot prove uniqueness and the pair is
// planned under `persisted_basis` (reported as `recomputedUnavailable`); it is never assumed.
export async function planHistoricalInferredClaim(env,{entry:rawEntry,pin:rawPin,candidates}={}){
 const checked=normalizeCohortEntry(rawEntry);
 const l=typeof rawEntry?.letterboxd==='string'?rawEntry.letterboxd:null,t=rawEntry?.tmdb==null?null:String(rawEntry.tmdb);
 if(!checked.ok)return verdict(checked.verdict,checked.reason,{lid:l,tmdb:t});
 const entry=checked.entry;
 const pinned=await normalizePin(rawPin);
 if(!pinned.ok)return verdict('not_proved',pinned.reason,{lid:entry.letterboxd,tmdb:entry.tmdb});
 const pin=pinned.pin;
 const out=(state,reason,extra)=>verdict(state,reason,{lid:entry.letterboxd,tmdb:entry.tmdb,...extra});
 // 3 (type). A TV id is never a movie: it is not proved and nothing is written.
 if(entry.tmdbType!=='movie')return out('not_proved','tmdb_not_movie');
 const gate=await readAuthority(env);
 if(gate.state!=='open')throw failed('film_person_not_open');
 const db=database(env);
 if(!db)throw failed('film_person_unavailable');
 const done=async result=>{
  const again=await readAuthority(env);
  if(again.state!=='open'||again.generation!==gate.generation)throw failed('film_person_generation_moved');
  return result;
 };
 try{
  // 3 and 4 (the Film side, shared with the ADR 0184 planner): unique trusted TMDB ownership, identity, redirect, retirement, no competing claim of the lid or the Film.
  const side=await proveFilmSide(db,entry.letterboxd,entry.tmdb);
  if(side.refusal)return await done(out(side.refusal.verdict,side.refusal.reason,side.refusal.filmId?{filmId:side.refusal.filmId}:undefined));
  const {owner,lids}=side;
  // A Film that already holds A as its one trusted claim is `already` (a pass that writes nothing): its own evidence. The class says whose claim it is.
  if(lids.length){
   const row=await one(db,"SELECT provenance_json FROM film_external_id WHERE film_id=? AND scheme='letterboxd' AND value=?",[owner,entry.letterboxd]);
   let provenance=null;
   try{provenance=row?.provenance_json?JSON.parse(row.provenance_json):null;}catch{provenance=null;}
   const historical=!!provenance&&provenance.source===HISTORICAL_PROVENANCE_SOURCE&&provenance.rule===HISTORICAL_INFERRED_RULE;
   return await done(out('pass','already',{filmId:owner,already:true,claimClass:historical?'historical_inferred':'other',...(historical?{basis:provenance.basis??null,evidenceKey:provenance.evidenceKey??null}:{}),generation:gate.generation}));
  }
  // 4 (stored links in D1): the lid admitted to, or the rated admission naming, another Film or movie.
  const lidAdmission=await one(db,'SELECT film_id FROM film_lid_admission WHERE lid=?',[entry.letterboxd]);
  if(lidAdmission&&lidAdmission.film_id!==owner)return await done(out('conflict','lid_admitted_elsewhere',{filmId:owner}));
  const holder=await one(db,'SELECT film_id FROM film_rated_admission WHERE source_code=?',[entry.letterboxd]);
  if(holder&&holder.film_id!==owner)return await done(out('conflict','code_on_other_film',{filmId:owner}));
  const admission=await one(db,'SELECT tmdb,source_code FROM film_rated_admission WHERE film_id=?',[owner]);
  if(admission&&(String(admission.tmdb)!==entry.tmdb||admission.source_code!==entry.letterboxd))return await done(out('conflict','other_code_on_film',{filmId:owner}));
  // 4 and 5 (the ledger): another export code for n, or another movie for A, in any source. An asserted contradiction is a contradiction; a restriction of another code is a competing export code.
  const competition=await readHistoricalCompetition(db,{lid:entry.letterboxd,tmdb:entry.tmdb});
  if(competition.truncated)return await done(out('not_proved','competition_unbounded',{filmId:owner}));
  if([...competition.competingCodes,...competition.otherMovies].some(row=>row.polarity==='asserts'))return await done(out('conflict','contradicting_evidence',{filmId:owner}));
  if(competition.competingCodes.length)return await done(out('conflict','competing_export_code',{filmId:owner}));
  if(competition.otherMovies.length)return await done(out('conflict','lid_linked_to_other_tmdb',{filmId:owner}));
  // 2. The basis. Comparisons are made only where BOTH sides are available; any available comparison that fails is a contradiction (never a fallback).
  const facts=await filmFacts(db,owner);
  const nameKnown=!!entry.raw&&entry.raw.name!==null&&facts.originalTitle!==null,yearKnown=!!entry.raw&&entry.raw.year!==null&&facts.year!==null;
  if(nameKnown&&normTitle(entry.raw.name)!==normTitle(facts.originalTitle))return await done(out('conflict','raw_contradicts_match',{filmId:owner,detail:'title'}));
  if(yearKnown&&entry.raw.year!==facts.year)return await done(out('conflict','raw_contradicts_match',{filmId:owner,detail:'year'}));
  let basis='persisted_basis',recomputedUnavailable=null;
  if(nameKnown&&yearKnown){
   if(typeof candidates!=='function')recomputedUnavailable='candidate_index_absent';
   else{
    const found=(await candidates({name:normTitle(entry.raw.name),year:entry.raw.year})).map(String).filter(id=>id!==entry.tmdb);
    if(found.length)return await done(out('not_proved','ambiguous_candidates',{filmId:owner}));
    basis='recomputed';
   }
  }else recomputedUnavailable=entry.raw?'raw_or_film_input_missing':'raw_absent';
  // 5. The ledger of the pair itself: still a legal candidate (no non-inference restriction, no refutation, no owner action, nothing unresolved), the exact pair not retired, and no accepted row of another basis.
  const state=await readHistoricalPairState(db,{lid:entry.letterboxd,tmdb:entry.tmdb});
  if(state.retiredAccepted)return await done(out('conflict','accepted_inference_retired',{filmId:owner}));
  if(!state.candidateOk){
   const decision=await readAcceptedPairDecision(db,{lid:entry.letterboxd,tmdb:entry.tmdb});
   if(decision.veto)return await done(out(decision.veto.verdict,decision.veto.reason,{filmId:owner}));
   return await done(out('not_proved','owner_action_present',{filmId:owner}));
  }
  const root=await sourceRootOf({entry,pin,basis,film:facts});
  const ref=sourceRefOf({basis,entry});
  const evidence=await planIdentityEvidence(evidenceInputOf({entry,sourceRoot:root,sourceRef:ref,observedAt:pin.frozenAt}));
  if(state.acceptedHistorical){
   const present=await readEvidenceRow(db,evidence.evidenceKey);
   if(!present)return await done(out('not_proved','accepted_row_other_basis',{filmId:owner}));
  }
  const competitionGuard=historicalCompetitionGuard(entry.letterboxd,entry.tmdb);
  const candidateGuard=claimLedgerHistoricalCandidateGuard(entry.letterboxd,entry.tmdb);
  const guards=[...side.guards,
   // ONE combined negative guard (so the unit's 12-condition cap keeps three places for the operator's pins): the exact pair is still a legal candidate and not retired, no competing export code or other movie in the ledger, the lid admitted to or rated on no other Film.
   {sql:candidateGuard.sql+' AND '+competitionGuard.sql+' AND NOT EXISTS (SELECT 1 FROM film_lid_admission WHERE lid=? AND film_id<>?) AND NOT EXISTS (SELECT 1 FROM film_rated_admission WHERE (source_code=? AND film_id<>?) OR (film_id=? AND (source_code<>? OR tmdb<>?)))',
    params:[...candidateGuard.params,...competitionGuard.params,entry.letterboxd,owner,entry.letterboxd,owner,owner,entry.letterboxd,entry.tmdb]},
  ];
  return await done(out('pass','proved',{filmId:owner,already:false,basis,recomputedUnavailable,generation:gate.generation,evidenceKey:evidence.evidenceKey,sourceRoot:root,sourceRef:ref,guards,
   readSet:{ledger:{candidateOk:state.candidateOk,acceptedHistorical:state.acceptedHistorical},filmFacts:{title:facts.originalTitle!==null,year:facts.year!==null}}}));
 }catch(error){
  if(error?.code)throw error;
  throw failed('film_person_unavailable',error);
 }
}

// ---- the writer ----
// The unit input. `evidence` is a function, not content (the request id and content digest are the same with or without it): the batch's AFTER statements are the accepted-inference insert, the assertion that the exact proposition is stored (this batch's own insert or an
// identical earlier row) and the FINAL POSITIVE assertion that the one reduction now reads `acceptedHistorical`, made after the inserts so no precondition requires evidence that does not yet exist (decision 3).
function unitInputOf(plan,entry,pin,at,extraGuards){
 const rowInput=observedAt=>evidenceInputOf({entry,sourceRoot:plan.sourceRoot,sourceRef:plan.sourceRef,observedAt});
 return {id:plan.filmId,at,schemes:['letterboxd'],addOnly:true,guards:[...plan.guards,...extraGuards],
  evidence:async({requestId,at:batchAt})=>{
   const evidence=await planIdentityEvidence(rowInput(batchAt));
   if(evidence.evidenceKey!==plan.evidenceKey)throw failed('film_person_invalid');
   const proposition=evidencePropositionCondition(evidence);
   const positive=claimLedgerAcceptedHistoricalGuard(entry.letterboxd,entry.tmdb);
   return {before:[],after:[
    evidenceInsertStatement(evidence,{filmId:plan.filmId,requestId,at:batchAt}),
    [fenced.assertSql(proposition.sql),proposition.params],
    [fenced.assertSql(positive.sql),positive.params],
   ]};
  },
  externalIds:claimExternalIdsOf({entry,basis:plan.basis,evidenceKey:plan.evidenceKey})};
}

// Re-plans from the CURRENT stores (a receipt retry never replays a stale proof): the unit input, or null when the source no longer proves exactly this claim for the same Film and basis.
export async function replanHistoricalInferredClaim(env,{entry,pin,candidates,filmId,basis,now,extraGuards=[]}){
 const fresh=await planHistoricalInferredClaim(env,{entry,pin,candidates});
 if(fresh.verdict!=='pass'||fresh.already||fresh.filmId!==filmId||fresh.basis!==basis)return null;
 const checked=normalizeCohortEntry(entry);
 return unitInputOf(fresh,checked.entry,(await normalizePin(pin)).pin,(typeof now==='function'?now:()=>now||new Date().toISOString())(),extraGuards);
}

// The accepted state of a written claim, read back from the stores: the trusted claim with this rule's provenance, the pair reading `acceptedHistorical`, and the evidence row recorded. -> {ok, reason?}
export async function verifyHistoricalClaim(env,{lid,tmdb,filmId,evidenceKey}){
 const db=database(env);
 const claim=await one(db,"SELECT trusted,conflicting,provenance_json FROM film_external_id WHERE film_id=? AND scheme='letterboxd' AND value=?",[filmId,lid]);
 if(!claim||!isOwn(claim))return {ok:false,reason:'claim_absent'};
 let provenance=null;
 try{provenance=JSON.parse(claim.provenance_json);}catch{provenance=null;}
 if(!provenance||provenance.source!==HISTORICAL_PROVENANCE_SOURCE||provenance.rule!==HISTORICAL_INFERRED_RULE||String(provenance.tmdb)!==String(tmdb)||(evidenceKey&&provenance.evidenceKey!==evidenceKey))return {ok:false,reason:'provenance_mismatch'};
 const state=await readHistoricalPairState(db,{lid,tmdb});
 if(!state.acceptedHistorical)return {ok:false,reason:'accepted_row_not_in_force'};
 const row=await readEvidenceRow(db,provenance.evidenceKey);
 if(!row||row.filmId!==filmId)return {ok:false,reason:'evidence_row_missing'};
 return {ok:true};
}

// ONE claim: plan, then the fenced unit, then an AUTHORITATIVE readback. {state:'written'|'already'|'refused'|'unknown'|'deferred', verdict, reason, filmId, requestId?}. A refusal writes nothing and names its reason; `written` only when the readback finds the
// claim, its provenance and the in-force accepted row. `approvedPins`, `expectedFilmId` and `noReplay` are the operator's frozen-state fences (the same contract as `applyLetterboxdClaim`); `extraGuards` are at most HISTORICAL_EXTRA_GUARD_CAP caller pins asserted in the same batch.
export async function applyHistoricalInferredClaim(env,{event,entry:rawEntry,pin:rawPin,candidates,now,extraGuards=[],approvedPins=null,expectedFilmId,noReplay=false}={}){
 if(typeof event!=='string'||!event.trim())throw failed('film_person_invalid');
 if(!Array.isArray(extraGuards)||extraGuards.length>HISTORICAL_EXTRA_GUARD_CAP)throw failed('film_person_invalid');
 const clock=typeof now==='function'?now:()=>now||new Date().toISOString();
 const plan=await planHistoricalInferredClaim(env,{entry:rawEntry,pin:rawPin,candidates});
 const shown=({guards:_guards,...rest})=>rest;
 if(plan.verdict!=='pass')return {state:'refused',...plan};
 if(expectedFilmId!==undefined&&plan.filmId!==expectedFilmId)return {state:'refused',...shown(plan),verdict:'conflict',reason:'target_moved'};
 if(plan.already)return {state:'already',...plan};
 const entry=normalizeCohortEntry(rawEntry).entry,pin=(await normalizePin(rawPin)).pin;
 const input=unitInputOf(plan,entry,pin,clock(),extraGuards);
 const replan=()=>replanHistoricalInferredClaim(env,{entry:rawEntry,pin:rawPin,candidates,filmId:plan.filmId,basis:plan.basis,now:clock,extraGuards});
 const outcome=await applyFilmExternalIds(env,{origin:HISTORICAL_INFERRED_ORIGIN,event,input,replan,now:clock,...(approvedPins?{approvedPins}:{}),...(noReplay?{noReplay:true}:{})});
 if(outcome.state==='absent'||outcome.state==='skipped')return {state:'refused',...shown(plan),verdict:'not_proved',reason:outcome.state==='absent'?'film_absent':'film_person_route_not_open',outcomeState:outcome.state,requestId:outcome.requestId??null};
 if(outcome.state==='applied'||outcome.state==='already'||outcome.state==='noop'){
  const back=await verifyHistoricalClaim(env,{lid:entry.letterboxd,tmdb:entry.tmdb,filmId:plan.filmId,evidenceKey:plan.evidenceKey});
  if(back.ok)return {state:outcome.state==='noop'?'already':'written',...shown(plan),outcomeState:outcome.state,requestId:outcome.requestId??null};
  return {state:'unknown',...shown(plan),reason:'readback_'+back.reason,outcomeState:outcome.state,requestId:outcome.requestId??null};
 }
 return {state:outcome.state==='unknown'?'unknown':'deferred',...shown(plan),outcomeState:outcome.state,requestId:outcome.requestId??null};
}

// Bounded batch: items [{entry}] at most HISTORICAL_RUN_CAP, one after another (never in parallel). A typed infrastructure failure stops the batch and propagates; a refusal of one item never stops another. `dryRun: true` plans only and writes nothing.
// {dryRun, written, already, refused, unknown, deferred, wouldWrite, results}. More items than the cap is `film_person_bounded` (the operator splits the run and reports the remainder; nothing is dropped silently).
export async function applyHistoricalInferredClaims(env,{event,items=[],pin,candidates,now,dryRun=false,approvedPins=null}={}){
 if(!Array.isArray(items)||items.length>HISTORICAL_RUN_CAP)throw failed('film_person_bounded');
 const seen=new Set();
 for(const item of items){
  const key=String(item?.entry?.letterboxd);
  if(seen.has(key))throw failed('film_person_invalid');
  seen.add(key);
 }
 const counts={written:0,already:0,refused:0,unknown:0,deferred:0,wouldWrite:0},results=[];
 for(const item of items){
  let result;
  if(dryRun){
   const plan=await planHistoricalInferredClaim(env,{entry:item.entry,pin,candidates});
   const {guards:_guards,...rest}=plan;
   result={state:plan.verdict==='pass'?(plan.already?'already':'would_write'):'refused',...rest};
  }else result=await applyHistoricalInferredClaim(env,{event,entry:item.entry,pin,candidates,now,approvedPins,...(item.expectedFilmId!==undefined?{expectedFilmId:item.expectedFilmId}:{}),noReplay:true});
  if(result.state==='written')counts.written++;
  else if(result.state==='already')counts.already++;
  else if(result.state==='would_write')counts.wouldWrite++;
  else if(result.state==='unknown')counts.unknown++;
  else if(result.state==='deferred')counts.deferred++;
  else counts.refused++;
  results.push(result);
 }
 return {dryRun:!!dryRun,...counts,results};
}

// ---- correction (decision 7) ----
// An explicit, owner-gated, fenced action. input: {event, lid, tmdb, filmId, evidenceKey, correctionRef, now?, approvedPins?, extraGuards?}.
// `filmId`, `evidenceKey` and the pair PIN the exact claim and its historical provenance; a claim or accepted row that is not exactly that is refused. `correctionRef`: an owner-approved reference (printable ASCII) that roots the withdrawal row.
// -> {state:'withdrawn'|'removed'|'already'|'refused'|'unknown'|'deferred', ...}.
//  * `removed`: no independent authoritative proof stands: ONE batch removes the claim (the existing non-`addOnly` removal of the Film's `letterboxd` scheme, which by predicate 4 holds only this claim) and inserts the SCOPED refutation of the accepted row. Every evidence row is retained.
//  * `withdrawn`: an independent authoritative proof of the same pair (a live `page_check` or `owner_statement`) stands: ONLY the accepted-inference row is withdrawn; the claim is left.
//  * `already`: the accepted row is already withdrawn and the claim does not stand on it: a replay writes nothing.
export async function correctHistoricalInferredClaim(env,{event,lid,tmdb,filmId,evidenceKey,correctionRef,now,approvedPins=null,extraGuards=[]}={}){
 if(typeof event!=='string'||!event.trim()||!LID.test(String(lid))||!TMDB.test(String(tmdb))||typeof filmId!=='string'||!filmId.startsWith('film:')||typeof evidenceKey!=='string'||!HEX64.test(evidenceKey)||typeof correctionRef!=='string'||!REF.test(correctionRef))throw failed('film_person_invalid');
 if(!Array.isArray(extraGuards)||extraGuards.length>HISTORICAL_EXTRA_GUARD_CAP)throw failed('film_person_invalid');
 const clock=typeof now==='function'?now:()=>now||new Date().toISOString();
 const gate=await readAuthority(env);
 if(gate.state!=='open')throw failed('film_person_not_open');
 const db=database(env);
 const refuse=(reason,extra={})=>({state:'refused',reason,lid,tmdb,filmId,...extra});
 const row=await readEvidenceRow(db,evidenceKey);
 if(!row||row.subject!==lid||row.object!==tmdb||row.scope!==HISTORICAL_INFERRED_RULE||row.polarity!=='asserts'||row.method!=='title_year'||row.route!=='letterboxd_export_import')return refuse('accepted_row_not_pinned');
 if(row.filmId!==filmId)return refuse('accepted_row_other_film');
 const state=await readHistoricalPairState(db,{lid,tmdb});
 const claim=await one(db,"SELECT trusted,conflicting,provenance_json FROM film_external_id WHERE film_id=? AND scheme='letterboxd' AND value=?",[filmId,lid]);
 let provenance=null;
 try{provenance=claim?.provenance_json?JSON.parse(claim.provenance_json):null;}catch{provenance=null;}
 const historicalClaim=!!claim&&isOwn(claim)&&!!provenance&&provenance.source===HISTORICAL_PROVENANCE_SOURCE&&provenance.rule===HISTORICAL_INFERRED_RULE&&provenance.evidenceKey===evidenceKey&&String(provenance.tmdb)===tmdb;
 if(!state.acceptedHistorical){
  // The accepted row is already withdrawn (replay) or was never in force: nothing is written. A claim that still stands without the accepted row is for an owner look, never silently removed here.
  if(state.retiredAccepted&&!claim)return {state:'already',lid,tmdb,filmId};
  return refuse(state.retiredAccepted?'claim_stands_without_accepted_row':'accepted_row_not_in_force');
 }
 const decision=await readAcceptedPairDecision(db,{lid,tmdb});
 const independent=decision.eligible;
 if(!independent&&!historicalClaim)return refuse('claim_not_pinned');
 const own=await many(db,"SELECT value FROM film_external_id WHERE film_id=? AND scheme='letterboxd'",[filmId]);
 if(!independent&&(own.length!==1||String(own[0].value)!==lid))return refuse('film_has_other_letterboxd_value');
 const rootInput=observedAt=>({subject:{kind:'letterboxd_lid',value:lid},relation:'same_work',object:{kind:'tmdb_movie',value:tmdb},polarity:'refutes',route:'owner_action',method:'owner_statement',
  sourceRoot:null,sourceRef:correctionRef,sourceScope:HISTORICAL_INFERRED_RULE,scopeEvidenceKey:evidenceKey,observedAt,origin:'live'});
 const sourceRoot=await digestOf({v:1,rule:HISTORICAL_INFERRED_RULE,action:'correction',pair:{letterboxd:lid,tmdb},evidenceKey,correctionRef});
 const planOf=async observedAt=>planHistoricalWithdrawal({...rootInput(observedAt),sourceRoot});
 const withdrawal=await planOf(clock());
 const stillPinned=acceptedRowStoredGuard(evidenceKey,filmId,HISTORICAL_INFERRED_RULE);
 const acceptedNow=claimLedgerAcceptedHistoricalGuard(lid,tmdb);
 if(independent){
  // Only the accepted-inference row is withdrawn; the independently verified claim stays. The evidence-only operation is the existing receipted fenced writer.
  const outcome=await recordIdentityEvidence(env,{evidence:{...rootInput(clock()),sourceRoot},filmId,now:clock,historicalWithdrawal:true});
  const back=await readHistoricalPairState(db,{lid,tmdb});
  if(outcome.state==='present'&&back.retiredAccepted)return {state:'already',lid,tmdb,filmId,evidenceKey:withdrawal.evidenceKey};
  if(!back.acceptedHistorical&&back.retiredAccepted)return {state:'withdrawn',lid,tmdb,filmId,independentProof:true,withdrawalKey:withdrawal.evidenceKey,requestId:outcome.requestId??null};
  return {state:'unknown',lid,tmdb,filmId,reason:'readback_accepted_row_still_in_force',withdrawalKey:withdrawal.evidenceKey};
 }
 const input={id:filmId,at:clock(),schemes:['letterboxd'],externalIds:[],guards:[
   {sql:stillPinned.sql,params:stillPinned.params},
   {sql:acceptedNow.sql,params:acceptedNow.params},
   ...extraGuards],
  evidence:async({requestId,at})=>{
   const plan=await planOf(at);
   if(plan.evidenceKey!==withdrawal.evidenceKey)throw failed('film_person_invalid');
   const proposition=evidencePropositionCondition(plan);
   return {before:[],after:[evidenceInsertStatement(plan,{filmId,requestId,at}),[fenced.assertSql(proposition.sql),proposition.params]]};
  }};
 const outcome=await applyFilmExternalIds(env,{origin:HISTORICAL_CORRECTION_ORIGIN,event,input,now:clock,...(approvedPins?{approvedPins}:{}),noReplay:true});
 if(outcome.state==='absent'||outcome.state==='skipped')return refuse(outcome.state==='absent'?'film_absent':'film_person_route_not_open',{outcomeState:outcome.state});
 if(outcome.state==='applied'||outcome.state==='already'||outcome.state==='noop'){
  const after=await one(db,"SELECT 1 AS hit FROM film_external_id WHERE film_id=? AND scheme='letterboxd' AND value=?",[filmId,lid]);
  const back=await readHistoricalPairState(db,{lid,tmdb});
  if(!after&&back.retiredAccepted&&!back.acceptedHistorical)return {state:'removed',lid,tmdb,filmId,withdrawalKey:withdrawal.evidenceKey,requestId:outcome.requestId??null,outcomeState:outcome.state};
  return {state:'unknown',lid,tmdb,filmId,reason:'readback_correction_incomplete',outcomeState:outcome.state,requestId:outcome.requestId??null};
 }
 return {state:outcome.state==='unknown'?'unknown':'deferred',lid,tmdb,filmId,outcomeState:outcome.state,requestId:outcome.requestId??null};
}
