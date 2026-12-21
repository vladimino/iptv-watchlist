// AIR-961 (ADR 0244 node D8a-pre, prepared from AIR-816): the DORMANT, PURE canonical poster verdict that the D8a cutover will reuse.
// No D1 statement, no R2, no network, no clock, no write. AIR-816 adds the unbundled reader `src/canonical-poster-read.js`, which imports this module; the module is still not in the Worker script (build.mjs and scripts/bundle-scope.mjs name no path to it or to that reader), so no route, Workflow or scheduled
// path can reach it. The current readers (`catalogPosters`/`posterFor`, `catalogMetadataFromD1`, `catalogMetadataTextByFilmId`, the weekly writer, the R2 negatives index, the outbox) are untouched. It is NOT a second read
// model and adds no SQL authority: it takes facts in the REAL row shapes the existing bounded readers produce for ONE canonical `film.id`, and reuses the shared derivations `normalizeValue` and `valueDigest`
// (src/film-metadata-provenance.js). The cutover (AIR-816, after D6) decides which reader feeds it.
//
// GROUNDING (what the schema and the existing code actually say):
//  - `film_metadata_field` (migration 0049) has NO explicit-null column. A row binds a STORED value through `value_digest` (SHA-256 of the canonical JSON of the stored value, ADR 0214 decision 2); a row next to a NULL value, or a digest that
//    is not the stored value's, is a `provenance_mismatch` and proves nothing (the same rule as `scalar` in src/prediction-model-input.js). So absence is NEVER inferred from that table.
//  - A raw NULL is TYPED ABSENCE only when every applicable core source settled terminally under the CURRENT anchor digest and reported the field `absent` (src/catalog-enrichment-drain.js `typedAbsent`, ADR 0244 decision 7). That
//    derivation is a closure of the drain and is not exported, so this module does not repeat it: the caller passes its result as `absence`. Omitted or unreadable absence is unknown; the missing export is an open question on AIR-816.
//  - Protection is the WRITE-time lock of src/film-metadata-provenance.js: a field row with `tier='owner'` (an owner pin; `released` and `automatic` are not locks) OR the metadata dimension row with `status='reviewed'` or `authority='owner'`.
//
// Verdict states (never a bare boolean, never a guessed absence):
//   present   a stored value that the consumers render (`https://`, see `displayablePosterUrl`; this is the display predicate of `storedPoster` / `catalogPosterPresent`, NOT URL validation). `proof` is `bound`
//             (digest equals the stored value), `unproven` (no field row), `mismatch` (a row binds another value) or `unknown` (the row read failed). Display presence is independent of proof and protection.
//   missing   typed source absence only.
//   unknown   anything not proved: failed or malformed reads, a raw NULL, a blank, a value that is not displayable, a provenance mismatch, an unresolved identity. Never rendered as missing, never filled from a fallback.
//   conflict  identity `conflict` or `unverified`: no value.
//   not_applicable  identity `absent`, `retired` or `cycle`: no canonical Film.
// `protection` is `unlocked` (both reads succeeded, neither locks), `protected` (a pin or a reviewed/owner dimension) or `unknown` (a read failed or is malformed); `reasons` lists why.
// `negative` appears only without a displayable value, and `actionable` is returned ONLY from `unlocked` protection, a successful Film-state read without an identity block, and explicit negative evidence; protected or unknown
// facts never imply eligible work. A fallback (the Letterboxd metadata cache, a programme or watchlist copy, `discovery_admission.poster`) is NEVER a source here (ADR 0244 decision 2).

import {normalizeValue,valueDigest} from './film-metadata-provenance.js';

export const POSTER_VERDICT_CONTRACT='canonical-poster-verdict/v2';
export const NO_POSTER_TTL_MS=90*24*60*60*1000;
export const NEGATIVE_KINDS=Object.freeze(['no_poster_on_tmdb','tmdb_id_mismatch']);
export const FIELD_TIERS=Object.freeze(['owner','automatic','released']);

const plain=value=>!!value&&typeof value==='object'&&!Array.isArray(value);
// The `film` part of `catalog_enrichment_state` accepts only `active` or `identity_disagreement` (migration 0047 CHECK `part <> 'film' OR status IN ('active','identity_disagreement')`); PK (film_id, part, source, slot) = (id, 'film', '*', 0).
export const FILM_PART_STATUSES=Object.freeze(['active','identity_disagreement']);
const readable=fact=>plain(fact)&&fact.unavailable!==true;
// The consumers' display predicate (src/worker.js `storedPoster`, src/discovery.js `catalogPosterPresent`): a string that starts with `https://`. Not URL validation; the legacy predicate is unchanged by this slice.
export const displayablePosterUrl=value=>typeof value==='string'&&value.startsWith('https://');

const result=(state,reason,extra={})=>({state,reason,value:null,proof:null,protection:{state:'unknown',reasons:[]},...extra});

function identityGate(identity){
 const kind=identity?.verdict;
 if(kind==='found'||kind==='redirected')return null;
 if(kind==='unavailable')return result('unknown','identity_unavailable');
 if(kind==='conflict'||kind==='unverified')return result('conflict','identity_'+kind);
 if(kind==='absent'||kind==='retired'||kind==='cycle')return result('not_applicable','identity_'+kind);
 return result('unknown','identity_not_resolved');
}

// Protection from the two real facts. `field`: {unavailable:true} | {row:null} | {row:{tier,value_digest}}; `dimension`: {unavailable:true} | {row:null} | {row:{status,authority}}. Anything else is a malformed read, hence unknown.
export function protectionOf(field,dimension){
 const reasons=[];let unknown=false;
 if(!readable(field)||!('row' in field)||(field.row!==null&&!plain(field.row)))unknown=true;
 else if(field.row!==null){
  if(field.row.tier==='owner')reasons.push('owner_pin');
  else if(!FIELD_TIERS.includes(field.row.tier)||typeof field.row.value_digest!=='string')unknown=true;
 }
 if(!readable(dimension)||!('row' in dimension)||(dimension.row!==null&&!plain(dimension.row)))unknown=true;
 else if(dimension.row!==null){
  // The columns are `status TEXT NOT NULL` and `authority TEXT` (NULL or text): both keys must be present. A lock that IS known wins; otherwise a missing or non-text authority is unknown, never "no lock".
  if(dimension.row.status==='reviewed')reasons.push('dimension_reviewed');
  if(dimension.row.authority==='owner')reasons.push('dimension_owner');
  if(typeof dimension.row.status!=='string'||!('authority' in dimension.row)||(dimension.row.authority!==null&&typeof dimension.row.authority!=='string'))unknown=true;
 }
 if(reasons.length)return {state:'protected',reasons};
 return unknown?{state:'unknown',reasons:['protection_unread']}:{state:'unlocked',reasons:[]};
}

// The legacy negative entry, validated like `catalogPosterNegativesParse` (src/discovery.js): `checkedAt` and `nextCheckAt` are STRINGS that parse as dates (a number is not accepted), `tmdb_id_mismatch` carries `checkedAt`
// only, `no_poster_on_tmdb` also `nextCheckAt`. Anything else is unreadable. `evidence`: {record:null} (a successful read that found no record) | {record:entry} | {unavailable:true}; every other value, including `undefined`,
// is missing evidence and is unreadable, never "no record". TTL against the CALLER's clock; no clock is unreadable. No new TTL or cutover decision lives here.
const dateText=value=>typeof value==='string'&&Number.isFinite(Date.parse(value));
export function negativeDisposition(evidence,nowMs){
 if(!plain(evidence))return {kind:'unreadable',reason:'negative_evidence_missing'};
 if(evidence.unavailable===true)return {kind:'unreadable',reason:'negative_unavailable'};
 if(!('record' in evidence))return {kind:'unreadable',reason:'negative_evidence_missing'};
 const entry=evidence.record;
 if(entry===null)return {kind:'actionable',reason:'no_record'};
 if(!plain(entry))return {kind:'unreadable',reason:'negative_unreadable'};
 if(entry.status==='tmdb_id_mismatch')return dateText(entry.checkedAt)?{kind:'identity_review',reason:'tmdb_id_mismatch'}:{kind:'unreadable',reason:'negative_unreadable'};
 if(entry.status!=='no_poster_on_tmdb'||!dateText(entry.checkedAt)||!dateText(entry.nextCheckAt))return {kind:'unreadable',reason:'negative_unreadable'};
 if(typeof nowMs!=='number'||!Number.isFinite(nowMs))return {kind:'unreadable',reason:'clock_unavailable'};
 return Date.parse(entry.nextCheckAt)<=nowMs?{kind:'actionable',reason:'ttl_expired'}:{kind:'no_poster_held',reason:'no_poster_on_tmdb',nextCheckAt:entry.nextCheckAt};
}

// Work classification for a Film without a displayable poster. Order: a typed identity block, protection, an unreadable Film state, then the negative. Only the last step can say `actionable`.
function workOf(input,protection){
 const {state,negative,nowMs}=input;
 if(readable(state)&&'filmPart' in state&&plain(state.filmPart)&&state.filmPart.status==='identity_disagreement')return {kind:'identity_review',reason:'identity_disagreement'};
 if(protection.state==='protected')return {kind:'protected',reason:protection.reasons[0]};
 if(protection.state==='unknown')return {kind:'unreadable',reason:'protection_unavailable'};
 if(!readable(state)||!('filmPart' in state)||(state.filmPart!==null&&!(plain(state.filmPart)&&FILM_PART_STATUSES.includes(state.filmPart.status))))return {kind:'unreadable',reason:'state_unavailable'};
 return negativeDisposition(negative,nowMs);
}

// input: every fact is already read for ONE canonical Film, in its real row shape; a failed read is `{unavailable:true}`. A missing key is a missing read (unknown), never a successful empty read.
//   identity   {verdict} (ADR 0216)
//   metadata   {unavailable:true} | {row:null} | {row:{poster}}           the `film_metadata` read (`row:null` is a successful read of no row)
//   field      {unavailable:true} | {row:null} | {row:{tier,value_digest}}   the `film_metadata_field` poster row (PK film_id+field)
//   dimension  {unavailable:true} | {row:null} | {row:{status,authority}}    the Film's `metadata` `film_dimension` row, PK (film_id, dimension); `authority` is NULL or text and must be present
//   state      {unavailable:true} | {filmPart:null} | {filmPart:{status}}    the `film` part of `catalog_enrichment_state`, status `active` or `identity_disagreement` only
//   absence    {unavailable:true} | {typed:boolean}                          the caller's typed-source-absence derivation (see GROUNDING)
//   negative   {unavailable:true} | {record:null} | {record:entry}           the legacy negative evidence for the Film's verified TMDB id
//   nowMs      the caller's clock
export function canonicalPosterVerdict(input={}){
 const gate=identityGate(input.identity);
 if(gate)return gate;
 const {metadata,field,absence}=input;
 const protection=protectionOf(field,input.dimension);
 const out=(state,reason,extra={})=>result(state,reason,{protection,...extra});
 if(!readable(metadata)||!('row' in metadata)||(metadata.row!==null&&!(plain(metadata.row)&&'poster' in metadata.row)))return out('unknown','metadata_unavailable');
 // `poster` must be an explicit column of the row: an omitted key is a malformed read, not a NULL.
 const raw=metadata.row?metadata.row.poster:null;
 if(raw!==null&&typeof raw!=='string')return out('unknown','value_wrong_type',{negative:workOf(input,protection)});
 const stored=raw===null?null:normalizeValue('poster',raw);
 // A blank or whitespace string is a STORED value, not a raw NULL, so it is never absence (the drain's `fieldOf` types absence only for a NULL).
 if(typeof raw==='string'&&stored===null)return out('unknown','blank_value',{proof:'unknown',negative:workOf(input,protection)});
 const row=readable(field)&&'row' in field&&(field.row===null||plain(field.row))?field.row:undefined;
 if(stored!==null&&displayablePosterUrl(stored)){
  const proof=row===undefined?'unknown':row===null?'unproven':typeof row.value_digest!=='string'?'unknown':row.value_digest===valueDigest(stored)?'bound':'mismatch';
  return out('present','stored',{value:stored,proof,...(readable(input.state)&&input.state.filmPart?.status==='identity_disagreement'?{identityReview:true}:{})});
 }
 const negative=workOf(input,protection);
 if(stored!==null)return out('unknown','value_not_displayable',{proof:'unknown',negative});
 // A raw NULL: only typed source absence proves anything, and a provenance row next to it contradicts the digest binding.
 if(row===undefined)return out('unknown','provenance_unavailable',{negative});
 if(row!==null)return out('unknown','provenance_mismatch',{proof:'mismatch',negative});
 if(!metadata.row)return out('unknown','no_metadata_row',{negative});
 if(readable(absence)&&absence.typed===true)return out('missing','typed_absence',{proof:'typed',negative});
 return out('unknown','null_unproved',{negative});
}
