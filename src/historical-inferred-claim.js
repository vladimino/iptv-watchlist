// ADR 0255 (Accepted, option A, 12 December 2026), card H1 (AIR-930): the DORMANT Film-owned planner, writer and correction of the versioned rule `historical_inferred_v1`.
// Nothing in the Worker imports this module; no route, Workflow, cron or producer calls it; merging it authorizes NO production read or write. The offline operator that drives it for H2 (dry run) and H3 (owner-gated apply) is
// `scripts/historical-inferred-runner.mjs`; the contract is docs/runbooks/historical-inferred-claims.md.
//
// WHAT IT DOES. For ONE pair of the pinned historical cohort (a stored legacy inferred pair `{letterboxd: A, tmdb: n}` of the ORIGINAL pre-ADR freeze) it decides, at write time and from stored data only, whether the existing canonical Film that owns the
// trusted `tmdb` claim `n` may also receive the trusted `letterboxd` claim `A`. The stored `inferred` mark is an input that finds the candidate, never proof of a predicate (ADR 0255 decision 2). The verdict is typed (`pass`, `conflict`, `not_proved`) per ADR 0184
// decision 3; only `pass` writes. It never creates a Film, never admits anything, never calls upstream, never re-checks upstream and is not available to a live admission, Discovery or any TMDB-first input.
//
// THE SOURCE IS SEALED, NOT CALLER JSON (review P1.1). The cohort is a `sealFreeze` manifest pinned by digest and cutoff; each entry is verified against the retained Ratings link index and fact record (`historical-inferred-source.js`), competing pairs inside the freeze
// or in the stored links are conflicts before any selection, a raw name/year that is present needs a COMPLETE candidate index (never a fallback), and every proven input (source documents, Film facts and revision, generation, evidence key, source root) is a pin
// of the write: a plan that differs from the approved pins is a typed `drift` refusal, and a batch whose precondition moved is `moved_during_commit` (nothing written, no silent replan).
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
// is retained. When an independent authoritative proof of the same pair stands, only the accepted-inference row is withdrawn (through the same unit) and the claim is left; both branches assert the exact claim, provenance, accepted row and absence/presence of independent proof INSIDE the batch. Reattachment of the exact retired pair is refused by predicate 5.
import {database,failed,many,one,readAuthority} from './film-person-authority.js';
import {digestOf} from './canonical-receipts.js';
import {fenced} from './canonical-mutations.js';
import {FILM_EXTERNAL_IDS_OPERATION,applyFilmExternalIds,filmExternalIdsDigest} from './canonical-film-external-ids-producer.js';
import {proveFilmSide} from './canonical-letterboxd-claim.js';
import {HISTORICAL_INFERRED_RULE,claimLedgerAcceptedHistoricalStatement,claimLedgerHistoricalCandidateStatement,claimLedgerHistoricalOnlyProofStatement,claimLedgerIndependentProofStatement,claimLedgerRetiredStatement,readAcceptedPairDecision,readHistoricalPairState} from './claim-ledger-veto.js';
import {evidenceInsertStatement,evidencePropositionCondition,planHistoricalWithdrawal,planIdentityEvidence,recordIdentityEvidence} from './identity-evidence.js';
import {acceptedRowStoredGuard,documentWitnessGuard,historicalCompetitionGuard,readEvidenceRow,readHistoricalCompetition,readWithdrawalOf,readYearWitness,witnessKey,yearWitnessGuard} from './historical-inferred-ledger.js';
import {COHORT_MARK_BASIS,readRetainedPair} from './historical-inferred-source.js';
import {normTitle} from './letterboxd-match.js';

export {HISTORICAL_INFERRED_RULE};
export const HISTORICAL_INFERRED_ORIGIN='historical_inferred_claim';
export const HISTORICAL_CORRECTION_ORIGIN='historical_inferred_correction';
export const HISTORICAL_PROVENANCE_SOURCE='historical_inferred';
export const HISTORICAL_ADR='255';
export {COHORT_MARK_BASIS};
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
// The digest of one entry (it covers the retained raw, so a changed retained input is a different entry).
export const entryDigest=entry=>digestOf({v:1,letterboxd:entry.letterboxd,tmdb:entry.tmdb,kind:entry.kind,basis:entry.basis,sourceRef:entry.sourceRef,recordRef:entry.recordRef,tmdbType:entry.tmdbType,raw:entry.raw?{name:entry.raw.name,year:entry.raw.year}:null});
export const pairKeyOf=(lid,tmdb)=>lid+'|'+tmdb;

// ---- the sealed freeze (review P1.1): the retained ORIGINAL pre-ADR freeze manifest {schemaVersion:1, frozenAt, entries:[cohort entry]}, validated whole and sealed. A planner accepts only a sealed freeze whose digest the pin names, so a caller
// cannot supply a self-consistent entry list: an entry counts only as a MEMBER of the pinned manifest, and the current retained record must still carry its mark (src/historical-inferred-source.js). Pairs that compete INSIDE the freeze
// (one code with two movies, one movie with two codes) are flagged and are conflicts, never decided by whichever writes first. The manifest content comes from the AIR-902 executor's private frozen inputs; it is never committed.
const SEALED=new WeakSet();
export const FREEZE_ENTRY_CAP=5000;
// Object.freeze does not freeze a Map or a Set: the sealed collections refuse every mutation after the seal.
class ReadonlyMap extends Map{constructor(entries){super(entries);this.locked=true;}set(k,v){if(this.locked)throw failed('film_person_invalid');return super.set(k,v);}delete(){throw failed('film_person_invalid');}clear(){throw failed('film_person_invalid');}}
class ReadonlySet extends Set{constructor(values){super(values);this.locked=true;}add(v){if(this.locked)throw failed('film_person_invalid');return super.add(v);}delete(){throw failed('film_person_invalid');}clear(){throw failed('film_person_invalid');}}
export async function sealFreeze(raw){
 if(!plain(raw)||raw.schemaVersion!==1||typeof raw.frozenAt!=='string'||!ISO.test(raw.frozenAt)||!Number.isFinite(Date.parse(raw.frozenAt))||!Array.isArray(raw.entries))return {ok:false,reason:'freeze_malformed'};
 if(raw.entries.length>FREEZE_ENTRY_CAP)return {ok:false,reason:'freeze_too_large'};
 const entries=new Map(),byLid=new Map(),byTmdb=new Map(),digests=[];
 for(const item of raw.entries){
  const checked=normalizeCohortEntry(item);
  if(!checked.ok)return {ok:false,reason:'freeze_entry_'+checked.reason};
  const entry=checked.entry,key=pairKeyOf(entry.letterboxd,entry.tmdb);
  if(entries.has(key))return {ok:false,reason:'freeze_duplicate_pair'};
  entries.set(key,entry);
  if(!byLid.has(entry.letterboxd))byLid.set(entry.letterboxd,new Set());
  byLid.get(entry.letterboxd).add(entry.tmdb);
  if(!byTmdb.has(entry.tmdb))byTmdb.set(entry.tmdb,new Set());
  byTmdb.get(entry.tmdb).add(entry.letterboxd);
  digests.push(await entryDigest(entry));
 }
 digests.sort();
 const competing=new Set([...entries.values()].filter(e=>byLid.get(e.letterboxd).size>1||byTmdb.get(e.tmdb).size>1).map(e=>pairKeyOf(e.letterboxd,e.tmdb)));
 if(raw.bundleDigest!==undefined&&(typeof raw.bundleDigest!=='string'||!HEX64.test(raw.bundleDigest)))return {ok:false,reason:'freeze_bundle_digest_invalid'};
 const bundleDigest=raw.bundleDigest??null;
 const freeze=Object.freeze({frozenAt:raw.frozenAt,entries:new ReadonlyMap(entries),competing:new ReadonlySet(competing),count:entries.size,bundleDigest,digest:await digestOf({v:1,rule:HISTORICAL_INFERRED_RULE,frozenAt:raw.frozenAt,bundleDigest,entries:digests})});
 SEALED.add(freeze);
 return {ok:true,freeze};
}
// The pin of one run: the freeze digest and cutoff of the ORIGINAL pre-ADR freeze and the rule pin. -> {ok, pin} | {ok:false, reason}. A pin that does not match the sealed freeze is refused.
export async function normalizePin(pin,freeze){
 if(!plain(pin)||typeof pin.freezeDigest!=='string'||!HEX64.test(pin.freezeDigest)||typeof pin.frozenAt!=='string'||!ISO.test(pin.frozenAt)||!Number.isFinite(Date.parse(pin.frozenAt)))return {ok:false,reason:'pin_invalid'};
 const rule=await ruleDigest();
 if(pin.ruleDigest!==rule)return {ok:false,reason:'rule_pin_mismatch'};
 if(!freeze||!SEALED.has(freeze))return {ok:false,reason:'freeze_not_sealed'};
 if(freeze.digest!==pin.freezeDigest||freeze.frozenAt!==pin.frozenAt)return {ok:false,reason:'freeze_pin_mismatch'};
 // a freeze extracted from the original bundle is pinned by the bundle's manifest digest as well
 if((freeze.bundleDigest??null)!==(pin.bundleDigest??null))return {ok:false,reason:'bundle_pin_mismatch'};
 return {ok:true,pin:Object.freeze({freezeDigest:pin.freezeDigest,frozenAt:pin.frozenAt,ruleDigest:rule,bundleDigest:freeze.bundleDigest})};
}

// ---- the evidence row and the provenance (decision 3) ----
// The source root of the accepted-inference row: the SHA-256 of the BASIS-SPECIFIC canonical payload. `persisted_basis`: the persisted exact pair, kind, mark basis, export sourceRef, the record reference, the original freeze digest and cutoff and the
// rule pin. `recomputed`: the same plus the raw export name and year and the Film's stored original title and year. No private identifier is ever sent to GitHub: only this digest is stored.
export function sourceRootOf({entry,pin,basis,film=null}){
 const payload={v:1,rule:HISTORICAL_INFERRED_RULE,adr:Number(HISTORICAL_ADR),basis,pair:{letterboxd:entry.letterboxd,tmdb:entry.tmdb},mark:{kind:entry.kind,basis:entry.basis,sourceRef:entry.sourceRef},recordRef:entry.recordRef,
  freezeDigest:pin.freezeDigest,frozenAt:pin.frozenAt,ruleDigest:pin.ruleDigest,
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

// ---- the facts the `recomputed` basis reads: the stored original title and year, and the Film revision the plan read ----
async function filmFacts(db,filmId){
 const row=await one(db,"SELECT f.original_title AS title,(SELECT year FROM film_metadata WHERE film_id=f.id) AS year,COALESCE((SELECT revision FROM canonical_revision WHERE kind='film' AND id=f.id),0) AS revision FROM film f WHERE f.id=?",[filmId]);
 const title=typeof row?.title==='string'&&row.title.trim()?row.title:null;
 const year=row&&row.year!=null&&Number.isInteger(Number(row.year))&&Number(row.year)>0?Number(row.year):null;
 return {originalTitle:title,year,revision:Number(row?.revision??0)};
}
// The exact pins of one planned item: what an approval freezes and what a write, a replan and a replay must still equal (review P1.1/P1.2).
export const pinsOf=plan=>({filmId:plan.filmId,basis:plan.basis,evidenceKey:plan.evidenceKey,sourceRoot:plan.sourceRoot,linksEtag:plan.source.links.etag,recordEtag:plan.source.record.etag,recordKey:plan.source.recordKey,filmRevision:plan.facts.revision,factsDigest:plan.factsDigest,yearWitness:plan.yearWitness?witnessKey(plan.yearWitness):null});
const PIN_FIELDS=['filmId','basis','evidenceKey','sourceRoot','linksEtag','recordEtag','recordKey','filmRevision','factsDigest','yearWitness'];
const samePins=(a,b)=>!!a&&!!b&&PIN_FIELDS.every(field=>a[field]===b[field]);
// AIR-930 owner-approved H3 contract (13 Dec 2026), `witnesses:'fresh'`, persisted_basis only. The IMMUTABLE pins are the identity of the approved item: the Film, the basis, the evidence key and the source root (which for `persisted_basis` is a function of the pair, the mark,
// the record reference and the freeze/rule pins only, never of the Film's title, year, revision or any document ETag) and the retained record key. The WITNESS pins are observations of mutable state (the Film revision and its title/year digest, the two document ETags): in `fresh`
// mode they are NOT compared with the approval, they are reported by NAME (a diagnostic, no value), because every one of them is re-read by the fresh full plan of this very call and travels in the atomic batch (the revision CAS, the title/year equality and the document witnesses of
// THIS plan), so the write is exactly as safe as with pinned witnesses. Default `pinned` compares every pin as before.
export const IMMUTABLE_PINS=Object.freeze(['filmId','basis','evidenceKey','sourceRoot','recordKey']);
export const WITNESS_PINS=Object.freeze(['linksEtag','recordEtag','filmRevision','factsDigest']);
const nonEmpty=value=>typeof value==='string'&&value.length>0;
// ONE pure validator of the approved pins of a `fresh` item, used at manifest admission (the whole cohort, before any read, checkpoint or write) and again at the writer's entry. Field formats are the real ones: the evidence key, the source root, the facts digest and the two
// document ETags are SHA-256 hex; the Film id and the retained record key are non-empty strings; the revision a non-negative integer; the basis `persisted_basis`; NO year witness (that read-set belongs to `recomputed`, whose source root moves with the Film's title and year).
export const validFreshPins=pins=>!!pins&&typeof pins==='object'&&pins.basis==='persisted_basis'&&pins.yearWitness===null&&nonEmpty(pins.filmId)&&nonEmpty(pins.recordKey)
 &&['evidenceKey','sourceRoot','factsDigest','linksEtag','recordEtag'].every(field=>typeof pins[field]==='string'&&HEX64.test(pins[field]))&&Number.isInteger(pins.filmRevision)&&pins.filmRevision>=0;
const movedWitnesses=(plan,expect)=>{const now=pinsOf(plan);return WITNESS_PINS.filter(field=>now[field]!==expect[field]);};

// ---- the planner ----
// Read-only. {verdict, reason, lid, tmdb, basis?, filmId?, already?, generation?, evidenceKey?, sourceRoot?, sourceRef?, guards?, source?, facts?}. Typed infrastructure failures THROW and are never a verdict. `pair` is only a SELECTOR of the sealed `freeze`.
// `candidates` (optional): async ({name, year}) => {complete: true, ids: [tmdb id, ...]} the Films whose stored original title normalizes to `name` with that year. Only an explicit complete answer proves uniqueness: a missing, failing or incomplete
// index with raw inputs available and consistent is `not_proved` (never a fallback to `persisted_basis`, which only stands where no raw name or year is retained or comparable).
export async function planHistoricalInferredClaim(env,{pair,freeze,pin:rawPin,candidates}={}){
 const l=typeof pair?.letterboxd==='string'?pair.letterboxd:null,t=pair?.tmdb==null?null:String(pair.tmdb);
 const out=(state,reason,extra)=>verdict(state,reason,{lid:l,tmdb:t,...extra});
 if(!freeze||!SEALED.has(freeze))return out('not_proved','freeze_not_sealed');
 const pinned=await normalizePin(rawPin,freeze);
 if(!pinned.ok)return out('not_proved',pinned.reason);
 const pin=pinned.pin;
 const entry=l&&t?freeze.entries.get(pairKeyOf(l,t)):undefined;
 if(!entry)return out('not_proved','not_in_cohort');
 if(freeze.competing.has(pairKeyOf(l,t)))return out('conflict','competing_in_freeze');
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
  // 0/1 (the verified source): the current retained record must carry the very mark the freeze names; competing stored links and pairs are refused here.
  const source=await readRetainedPair(env,{lid:entry.letterboxd,tmdb:entry.tmdb,sourceRef:entry.sourceRef});
  if(!source.ok)return await done(out(source.verdict,source.reason));
  if(entry.recordRef!==source.recordKey)return await done(out('conflict','record_ref_differs'));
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
  const raw=entry.raw||{name:null,year:null};
  const nameKnown=raw.name!==null&&facts.originalTitle!==null,yearKnown=raw.year!==null&&facts.year!==null;
  if(nameKnown&&normTitle(raw.name)!==normTitle(facts.originalTitle))return await done(out('conflict','raw_contradicts_match',{filmId:owner,detail:'title'}));
  if(yearKnown&&raw.year!==facts.year)return await done(out('conflict','raw_contradicts_match',{filmId:owner,detail:'year'}));
  let yearWitness=null;
  let basis='persisted_basis',recomputedUnavailable=entry.raw?'raw_or_film_input_missing':'raw_absent';
  if(nameKnown&&yearKnown){
   // Raw inputs are available AND consistent: uniqueness must be PROVEN by a complete candidate answer; anything less is not_proved, never persisted_basis.
   if(typeof candidates!=='function')return await done(out('not_proved','candidate_index_unavailable',{filmId:owner}));
   let answer;
   try{answer=await candidates({name:normTitle(raw.name),year:raw.year});}catch{return await done(out('not_proved','candidate_index_unavailable',{filmId:owner}));}
   if(!plain(answer)||answer.complete!==true||!Array.isArray(answer.ids))return await done(out('not_proved','candidate_index_incomplete',{filmId:owner}));
   const ids=answer.ids.map(String);
   // the approved target MUST be among the candidates (an empty complete answer proves nothing) and the ONLY one
   if(!ids.includes(entry.tmdb))return await done(out('not_proved','candidate_target_absent',{filmId:owner}));
   if(ids.some(id=>id!==entry.tmdb))return await done(out('not_proved','ambiguous_candidates',{filmId:owner}));
   // The answer must carry the witness it was read under; the CURRENT witness must equal it (a Film that arrived since the read fails closed) and travels as a pin and a batch guard.
   const claimed=answer.witness;
   if(!plain(claimed)||!Number.isInteger(claimed.count)||typeof claimed.text!=='string')return await done(out('not_proved','candidate_index_incomplete',{filmId:owner,detail:'witness_missing'}));
   yearWitness=await readYearWitness(db,raw.year);
   if(yearWitness.tooLarge)return await done(out('not_proved','candidate_year_too_large',{filmId:owner}));
   if(yearWitness.text!==claimed.text)return await done(out('not_proved','candidate_index_stale',{filmId:owner}));
   basis='recomputed';recomputedUnavailable=null;
  }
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
  const factsDigest=await digestOf({title:facts.originalTitle,year:facts.year});
  const competitionGuard=historicalCompetitionGuard(entry.letterboxd,entry.tmdb);
  const links=documentWitnessGuard(source.witness.links),record=documentWitnessGuard(source.witness.record);
  // ONE combined NON-recursive guard (the unit's 12-condition cap keeps three places for the operator's pins): no competing export code or other movie in the ledger, the lid admitted to or rated on no other Film, the retained source documents unchanged
  // (the exact witness the plan read), the Film's stored title and year and revision unchanged. The recursive ledger conditions are separate hoisted statements of the batch (provider expression-depth limit, `claimLedger...Statement`).
  const guards=[...side.guards,
   {sql:competitionGuard.sql+' AND NOT EXISTS (SELECT 1 FROM film_lid_admission WHERE lid=? AND film_id<>?) AND NOT EXISTS (SELECT 1 FROM film_rated_admission WHERE (source_code=? AND film_id<>?) OR (film_id=? AND (source_code<>? OR tmdb<>?))) AND '+links.sql+' AND '+record.sql
     +" AND EXISTS (SELECT 1 FROM film f WHERE f.id=? AND f.original_title IS ? AND (SELECT year FROM film_metadata WHERE film_id=f.id) IS ?) AND COALESCE((SELECT revision FROM canonical_revision WHERE kind='film' AND id=?),0)=?",
    params:[...competitionGuard.params,entry.letterboxd,owner,entry.letterboxd,owner,owner,entry.letterboxd,entry.tmdb,...links.params,...record.params,owner,facts.originalTitle,facts.year,owner,facts.revision]},
   // the EXACT year read-set (P1.2c) is its own guard: its subquery would otherwise deepen the combined expression tree past the provider's depth limit
   ...(yearWitness?[yearWitnessGuard(raw.year,yearWitness)]:[]),
  ];
  return await done(out('pass','proved',{filmId:owner,already:false,basis,recomputedUnavailable,generation:gate.generation,evidenceKey:evidence.evidenceKey,sourceRoot:root,sourceRef:ref,guards,yearWitness,source:{recordKey:source.recordKey,links:source.witness.links,record:source.witness.record},facts,factsDigest}));
 }catch(error){
  if(error?.code)throw error;
  throw failed('film_person_unavailable',error);
 }
}

// ---- the writer ----
// The unit input. `evidence` is a function, not content (the request id and content digest are the same with or without it). BEFORE the claim insert: the recursive ledger condition as a hoisted statement (the pair is still a legal candidate and not
// retired). AFTER the inserts: the accepted-inference insert, the assertion that the exact proposition is stored (this batch's own insert or an identical earlier row) and the FINAL POSITIVE hoisted assertion that the one reduction now reads
// `acceptedHistorical` (decision 3).
function unitInputOf(plan,entry,at,extraGuards){
 return {id:plan.filmId,at,schemes:['letterboxd'],addOnly:true,guards:[...plan.guards,...extraGuards],
  evidence:async({requestId,at:batchAt})=>{
   const evidence=await planIdentityEvidence(evidenceInputOf({entry,sourceRoot:plan.sourceRoot,sourceRef:plan.sourceRef,observedAt:plan.pinnedAt}));
   if(evidence.evidenceKey!==plan.evidenceKey)throw failed('film_person_invalid');
   const proposition=evidencePropositionCondition(evidence);
   const candidate=claimLedgerHistoricalCandidateStatement(entry.letterboxd,entry.tmdb);
   const positive=claimLedgerAcceptedHistoricalStatement(entry.letterboxd,entry.tmdb);
   return {before:[[candidate.sql,candidate.params]],after:[
    evidenceInsertStatement(evidence,{filmId:plan.filmId,requestId,at:batchAt}),
    [fenced.assertSql(proposition.sql),proposition.params],
    [positive.sql,positive.params],
   ]};
  },
  externalIds:claimExternalIdsOf({entry,basis:plan.basis,evidenceKey:plan.evidenceKey})};
}
// The receipt that OWNS this evidence row (review P1.2a): the applied `film_external_ids` receipt of this origin whose request id is the one the accepted row was inserted under, for this Film and with the digest of the exact stored claim.
// Another applied receipt of the origin for the Film proves nothing.
const owningReceipt=async(db,{filmId,lid,provenance,row})=>{
 if(!row?.requestId)return false;
 const digest=await filmExternalIdsDigest({id:filmId,schemes:['letterboxd'],addOnly:true,externalIds:[{scheme:'letterboxd',value:lid,trusted:true,conflicting:false,provenance}]});
 return !!await one(db,"SELECT 1 AS ok FROM canonical_write_receipt WHERE request_id=? AND operation=? AND origin=? AND target_kind='film' AND target_id=? AND content_digest=? AND state='applied'",[row.requestId,FILM_EXTERNAL_IDS_OPERATION,HISTORICAL_INFERRED_ORIGIN,filmId,digest]);
};

// The accepted state of a written claim, read back from the stores: the trusted claim with this rule's provenance, the pair reading `acceptedHistorical`, the evidence row recorded for the Film and an APPLIED receipt of the unit. -> {ok, reason?}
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
 if(!await owningReceipt(db,{filmId,lid,provenance,row}))return {ok:false,reason:'receipt_not_applied'};
 return {ok:true};
}

// ONE claim: plan, compare to the approved pins, then the fenced unit, then an AUTHORITATIVE readback. {state:'written'|'already'|'refused'|'unknown'|'deferred', ...}. A refusal writes nothing and names its reason; `written` only when the readback
// finds the claim, its provenance, the in-force accepted row and the applied receipt. `expect` (the approved item pins, see `pinsOf`) makes ANY difference of the fresh plan a `drift` refusal before anything is reserved: a fresh plan for the same Film
// never silently uses another basis, source or read set. `approvedPins` and `noReplay` are the operator's frozen-state fences; `extraGuards` are at most HISTORICAL_EXTRA_GUARD_CAP caller pins asserted in the same batch.
export async function applyHistoricalInferredClaim(env,{event,pair,freeze,pin,candidates,now,extraGuards=[],approvedPins=null,expect=null,noReplay=false,witnesses='pinned'}={}){
 if(typeof event!=='string'||!event.trim())throw failed('film_person_invalid');
 // an unknown mode, or `fresh` without complete valid persisted_basis pins, fails CLOSED before any read
 if(witnesses!=='pinned'&&witnesses!=='fresh')throw failed('film_person_invalid');
 if(witnesses==='fresh'&&!validFreshPins(expect))throw failed('film_person_invalid');
 if(!Array.isArray(extraGuards)||extraGuards.length>HISTORICAL_EXTRA_GUARD_CAP)throw failed('film_person_invalid');
 const clock=typeof now==='function'?now:()=>now||new Date().toISOString();
 const plan=await planHistoricalInferredClaim(env,{pair,freeze,pin,candidates});
 // the diagnostic needs a fully planned PASS: the planner's `already` result carries no source or facts
 const moved=witnesses==='fresh'&&plan.verdict==='pass'&&!plan.already?movedWitnesses(plan,expect):null;
 const shown=({guards:_guards,...rest})=>({...rest,...(moved?{witnessMoved:moved}:{})});
 if(plan.verdict!=='pass')return {state:'refused',...shown(plan)};
 if(plan.already){
  if(expect&&plan.evidenceKey!==expect.evidenceKey)return {state:'refused',...shown(plan),verdict:'conflict',reason:'drift'};
  return {state:'already',...shown(plan)};
 }
 if(witnesses==='fresh'){
  // the identity of the approved item must be unchanged AND the fresh plan must itself be persisted_basis without a year witness (a basis shift is a different claim, never adapted to)
  if(plan.basis!=='persisted_basis'||plan.yearWitness||!IMMUTABLE_PINS.every(field=>pinsOf(plan)[field]===expect[field]))return {state:'refused',...shown(plan),verdict:'conflict',reason:'drift'};
 }else if(expect&&!samePins(pinsOf(plan),expect))return {state:'refused',...shown(plan),verdict:'conflict',reason:'drift'};
 const entry=freeze.entries.get(pairKeyOf(pair.letterboxd,String(pair.tmdb)));
 plan.pinnedAt=(await normalizePin(pin,freeze)).pin.frozenAt;
 const input=unitInputOf(plan,entry,clock(),extraGuards);
 // A receipt retry re-plans from the CURRENT stores and proceeds only while EVERY pin of this plan still holds; it never adapts to a moved source.
 const replan=async()=>{
  const fresh=await planHistoricalInferredClaim(env,{pair,freeze,pin,candidates});
  if(fresh.verdict!=='pass'||fresh.already||!samePins(pinsOf(fresh),pinsOf(plan)))return null;
  fresh.pinnedAt=plan.pinnedAt;
  return unitInputOf(fresh,entry,clock(),extraGuards);
 };
 let outcome;
 try{
  outcome=await applyFilmExternalIds(env,{origin:HISTORICAL_INFERRED_ORIGIN,event,input,replan,now:clock,...(approvedPins?{approvedPins}:{}),...(noReplay?{noReplay:true}:{})});
 }catch(error){
  // A failed CHECK rolls the WHOLE batch back (no claim, evidence or receipt): a precondition that moved between the plan and the commit is a typed refusal, never a silent replan.
  if(error&&(error.code==='film_person_precondition'||error.code==='film_person_fence'||error.code==='film_person_revision_conflict'))return {state:'refused',...shown(plan),verdict:'conflict',reason:'moved_during_commit'};
  throw error;
 }
 if(outcome.state==='absent'||outcome.state==='skipped')return {state:'refused',...shown(plan),verdict:'not_proved',reason:outcome.state==='absent'?'film_absent':'film_person_route_not_open',outcomeState:outcome.state,requestId:outcome.requestId??null};
 if(outcome.state==='applied'||outcome.state==='already'||outcome.state==='noop'){
  const back=await verifyHistoricalClaim(env,{lid:entry.letterboxd,tmdb:entry.tmdb,filmId:plan.filmId,evidenceKey:plan.evidenceKey});
  if(back.ok)return {state:outcome.state==='noop'?'already':'written',...shown(plan),outcomeState:outcome.state,requestId:outcome.requestId??null};
  return {state:'unknown',...shown(plan),reason:'readback_'+back.reason,outcomeState:outcome.state,requestId:outcome.requestId??null};
 }
 return {state:outcome.state==='unknown'?'unknown':'deferred',...shown(plan),outcomeState:outcome.state,requestId:outcome.requestId??null};
}

// The exact state of ONE approved item (review P1.2): `done` only when the Film holds THIS rule's claim with THIS evidence key, the accepted row is stored and in force and an applied receipt exists. A pre-existing claim of another provenance is
// not `done`. -> {done:boolean, reason?}.
export async function readExactItem(env,{lid,tmdb,filmId,evidenceKey}){
 const back=await verifyHistoricalClaim(env,{lid,tmdb,filmId,evidenceKey});
 return back.ok?{done:true}:{done:false,reason:back.reason};
}

// ---- correction (decision 7) ----
// An explicit, owner-gated action pinned to the exact accepted row and claim. input: {event, lid, tmdb, filmId, evidenceKey, correctionRef, now?, approvedPins?, extraGuards?}.
//  * `removed`: no independent authoritative proof stands: ONE fenced batch removes the claim (the existing non-`addOnly` removal of the Film's `letterboxd` scheme) and inserts the SCOPED refutation of the accepted row. The batch asserts, in the same
//    fence, that the exact claim (value, provenance text, the only `letterboxd` value) and the accepted row are still stored, the Film revision is the observed one, and that the accepted row is STILL the only proof (a proof that arrived after the plan
//    fails the batch and the claim is never erased); afterwards that the exact proposition is stored and the pair reads retired.
//  * `withdrawn`: an independent authoritative proof of the same pair stands: ONLY the accepted-inference row is withdrawn (the evidence-only writer under the same approved pins and rechecks: the claim still stands and the independent proof still stands).
//  * `already`: the EXACT accepted key is already withdrawn and the claim either is gone or stands on an independent proof: a replay writes nothing.
// A failed CHECK rolls the WHOLE batch back: a precondition that moved between the plan and the commit is a typed refusal (nothing written), never a silent retry.
const MOVED=new Set(['film_person_precondition','film_person_fence','film_person_revision_conflict']);
async function moved(run){try{return await run();}catch(error){if(error&&MOVED.has(error.code))return {refusedMoved:true};throw error;}}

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
 const decision=await readAcceptedPairDecision(db,{lid,tmdb});
 const independent=decision.eligible&&decision.veto===null;
 const withdrawn=await readWithdrawalOf(db,evidenceKey);
 if(withdrawn&&!state.acceptedHistorical){
  // Exact replay: the key is withdrawn. A claim that is gone, or that an independent proof keeps, is the finished state; a claim standing on nothing else is for an owner look.
  if(!claim||independent)return {state:'already',lid,tmdb,filmId,withdrawalKey:withdrawn.evidenceKey};
  return refuse('claim_stands_without_accepted_row');
 }
 if(!state.acceptedHistorical)return refuse('accepted_row_not_in_force');
 let provenance=null;
 try{provenance=claim?.provenance_json?JSON.parse(claim.provenance_json):null;}catch{provenance=null;}
 const historicalClaim=!!claim&&isOwn(claim)&&!!provenance&&provenance.source===HISTORICAL_PROVENANCE_SOURCE&&provenance.rule===HISTORICAL_INFERRED_RULE&&provenance.evidenceKey===evidenceKey&&String(provenance.tmdb)===tmdb;
 if(!independent&&!historicalClaim)return refuse('claim_not_pinned');
 const own=await many(db,"SELECT value FROM film_external_id WHERE film_id=? AND scheme='letterboxd'",[filmId]);
 if(!independent&&(own.length!==1||String(own[0].value)!==lid))return refuse('film_has_other_letterboxd_value');
 const revision=Number((await one(db,"SELECT COALESCE((SELECT revision FROM canonical_revision WHERE kind='film' AND id=?),0) AS revision",[filmId]))?.revision??0);
 const sourceRoot=await digestOf({v:1,rule:HISTORICAL_INFERRED_RULE,action:'correction',pair:{letterboxd:lid,tmdb},evidenceKey,correctionRef});
 const rowInput=observedAt=>({subject:{kind:'letterboxd_lid',value:lid},relation:'same_work',object:{kind:'tmdb_movie',value:tmdb},polarity:'refutes',route:'owner_action',method:'owner_statement',
  sourceRoot,sourceRef:correctionRef,sourceScope:HISTORICAL_INFERRED_RULE,scopeEvidenceKey:evidenceKey,observedAt,origin:'live'});
 const planOf=async observedAt=>planHistoricalWithdrawal(rowInput(observedAt));
 const planned=await planOf(clock());
 const stored=acceptedRowStoredGuard(evidenceKey,filmId,HISTORICAL_INFERRED_RULE);
 const revisionGuard={sql:"COALESCE((SELECT revision FROM canonical_revision WHERE kind='film' AND id=?),0)=?",params:[filmId,revision]};
 if(independent){
  // The claim stays: assert (inside the evidence-only batch, under the approved pins) that the claim still stands, the accepted row is still stored and the independent proof still stands.
  const proof=claimLedgerIndependentProofStatement(lid,tmdb);
  // the claim as it stands NOW (exact provenance text) or its absence: a claim that changed between the plan and the batch fails the batch
  const standing=claim?{sql:"EXISTS (SELECT 1 FROM film_external_id WHERE film_id=? AND scheme='letterboxd' AND value=? AND trusted=? AND conflicting=? AND provenance_json IS ?)",params:[filmId,lid,Number(claim.trusted),Number(claim.conflicting),claim.provenance_json??null]}
   :{sql:"NOT EXISTS (SELECT 1 FROM film_external_id WHERE film_id=? AND scheme='letterboxd' AND value=?)",params:[filmId,lid]};
  const outcome=await moved(()=>recordIdentityEvidence(env,{evidence:{...rowInput(clock())},filmId,now:clock,historicalWithdrawal:true,noReplay:true,
   extra:{...(approvedPins?{approvedPins}:{}),statements:[[fenced.assertSql(standing.sql),standing.params],[fenced.assertSql(stored.sql),stored.params],[proof.sql,proof.params],[fenced.assertSql(revisionGuard.sql),revisionGuard.params]]}}));
  if(outcome.refusedMoved)return refuse('moved_during_commit');
  const back=await readHistoricalPairState(db,{lid,tmdb});
  const exact=await readWithdrawalOf(db,evidenceKey);
  if(exact&&!back.acceptedHistorical)return {state:outcome.state==='present'?'already':'withdrawn',lid,tmdb,filmId,independentProof:true,withdrawalKey:exact.evidenceKey,requestId:outcome.requestId??null};
  return {state:'unknown',lid,tmdb,filmId,reason:'readback_accepted_row_still_in_force',withdrawalKey:planned.evidenceKey};
 }
 const claimExact={sql:"EXISTS (SELECT 1 FROM film_external_id WHERE film_id=? AND scheme='letterboxd' AND value=? AND trusted=1 AND conflicting=0 AND provenance_json IS ?) AND (SELECT COUNT(*) FROM film_external_id WHERE film_id=? AND scheme='letterboxd')=1",params:[filmId,lid,claim.provenance_json,filmId]};
 const input={id:filmId,at:clock(),schemes:['letterboxd'],externalIds:[],guards:[claimExact,stored,revisionGuard,...extraGuards],
  evidence:async({requestId,at})=>{
   const plan=await planOf(at);
   if(plan.evidenceKey!==planned.evidenceKey)throw failed('film_person_invalid');
   const proposition=evidencePropositionCondition(plan);
   const only=claimLedgerHistoricalOnlyProofStatement(lid,tmdb);
   const retired=claimLedgerRetiredStatement(lid,tmdb);
   return {before:[[only.sql,only.params]],after:[evidenceInsertStatement(plan,{filmId,requestId,at}),[fenced.assertSql(proposition.sql),proposition.params],[retired.sql,retired.params]]};
  }};
 const outcome=await moved(()=>applyFilmExternalIds(env,{origin:HISTORICAL_CORRECTION_ORIGIN,event,input,now:clock,...(approvedPins?{approvedPins}:{}),noReplay:true}));
 if(outcome.refusedMoved)return refuse('moved_during_commit');
 if(outcome.state==='absent'||outcome.state==='skipped')return refuse(outcome.state==='absent'?'film_absent':'film_person_route_not_open',{outcomeState:outcome.state});
 if(outcome.state==='applied'||outcome.state==='already'||outcome.state==='noop'){
  const after=await one(db,"SELECT 1 AS hit FROM film_external_id WHERE film_id=? AND scheme='letterboxd' AND value=?",[filmId,lid]);
  const back=await readHistoricalPairState(db,{lid,tmdb});
  const exact=await readWithdrawalOf(db,evidenceKey);
  if(!after&&exact&&back.retiredAccepted&&!back.acceptedHistorical)return {state:'removed',lid,tmdb,filmId,withdrawalKey:exact.evidenceKey,requestId:outcome.requestId??null,outcomeState:outcome.state};
  return {state:'unknown',lid,tmdb,filmId,reason:'readback_correction_incomplete',outcomeState:outcome.state,requestId:outcome.requestId??null};
 }
 return {state:outcome.state==='unknown'?'unknown':'deferred',lid,tmdb,filmId,outcomeState:outcome.state,requestId:outcome.requestId??null};
}
