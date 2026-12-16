// AIR-961 (ADR 0244 node D8a-pre, prepared from AIR-816): the DORMANT, PURE canonical poster verdict that the D8a cutover will reuse.
// No D1 statement, no R2, no network, no clock, no write, no import of the Worker, and nothing imports this module: it is not in the Worker script (build.mjs and
// scripts/bundle-scope.mjs name no path to it), so no route, Workflow or scheduled path can reach it. The current readers (`catalogPosters`/`posterFor`, `catalogMetadataFromD1`,
// `catalogMetadataTextByFilmId`, the weekly writer, the R2 negatives index and the outbox) are untouched. It is NOT a second read model: it takes facts that the existing bounded,
// indexed readers already return for ONE canonical `film.id` (the `film_metadata` row, the `film_metadata_field` poster provenance row, the Film's `catalog_enrichment_state`
// rows) and answers one typed verdict. The cutover (AIR-816, after D6) decides which reader feeds it; this file decides nothing about storage.
//
// Verdict states (never a bare boolean, never a guessed absence):
//   present   a usable poster URL is stored for the canonical Film (`value`); `locked` is true under an owner tier.
//   missing   the absence is PROVEN: explicit-null provenance (ADR 0214), never a raw NULL. Carries the negative disposition (`negative`) when one is supplied.
//   unknown   nothing is proved: unreadable or failed reads, a raw NULL, a stored value that is not a usable URL, an unresolved identity. Never rendered as missing, never filled from a fallback.
//   conflict  identity is not provable (claim conflict, unverified): no value is returned, like `identityBlocked` of the legacy reader.
//   not_applicable  the identity is absent, retired or a cycle: there is no canonical Film to hold a poster.
// `negative` (only on `missing`/`unknown` where the legacy queue would ask): `actionable` (no record or the TTL passed), `no_poster_held` (`no_poster_on_tmdb` until `nextCheckAt`),
// `identity_review` (`tmdb_id_mismatch`, no TTL, never actionable), `unreadable` (a negative record that cannot be read: the queue must not proceed, never `actionable`).
// A fallback (the Letterboxd metadata cache, a programme or watchlist copy, `discovery_admission.poster`) is NEVER a source here: it would be a second authority (ADR 0244 decision 2).

export const POSTER_VERDICT_CONTRACT='canonical-poster-verdict/v1';
export const NO_POSTER_TTL_MS=90*24*60*60*1000;
export const NEGATIVE_KINDS=Object.freeze(['no_poster_on_tmdb','tmdb_id_mismatch']);

const verdict=(state,reason,extra={})=>({state,reason,value:null,locked:false,...extra});
// The only URL shape any consumer renders today (`storedPoster` in the Worker and `catalogPosterPresent` in Discovery): an absolute https URL.
export const usablePosterUrl=value=>typeof value==='string'&&value.startsWith('https://');

// The identity verdicts of ADR 0216 as film-readiness.js reads them: found and redirected carry on; the rest end the question with the same classes.
function identityGate(identity){
 const kind=identity?.verdict;
 if(kind==='found'||kind==='redirected')return null;
 if(kind==='unavailable')return verdict('unknown','identity_unavailable');
 if(kind==='conflict'||kind==='unverified')return verdict('conflict','identity_'+kind);
 if(kind==='absent'||kind==='retired'||kind==='cycle')return verdict('not_applicable','identity_'+kind);
 return verdict('unknown','identity_not_resolved');
}

// One negative record, in the legacy index shape (`epg/catalog-poster-negatives.json` entry) or the typed equivalent the cutover chooses; `undefined` or `null` is "no record".
// TTL against the CALLER's clock (`nowMs`); an unparseable record is `unreadable`, never `actionable` (the legacy queue refuses to proceed on an unreadable index).
export function negativeDisposition(entry,nowMs){
 if(entry===undefined||entry===null)return {kind:'actionable',reason:'no_record'};
 if(entry.unreadable===true||typeof entry!=='object'||Array.isArray(entry))return {kind:'unreadable',reason:'negative_unreadable'};
 if(!Number.isFinite(nowMs))return {kind:'unreadable',reason:'clock_unavailable'};
 if(entry.status==='tmdb_id_mismatch')return Number.isFinite(Date.parse(entry.checkedAt))?{kind:'identity_review',reason:'tmdb_id_mismatch'}:{kind:'unreadable',reason:'negative_unreadable'};
 if(entry.status!=='no_poster_on_tmdb'||!Number.isFinite(Date.parse(entry.checkedAt))||!Number.isFinite(Date.parse(entry.nextCheckAt)))return {kind:'unreadable',reason:'negative_unreadable'};
 return Date.parse(entry.nextCheckAt)<=nowMs?{kind:'actionable',reason:'ttl_expired'}:{kind:'no_poster_held',reason:'no_poster_on_tmdb',nextCheckAt:entry.nextCheckAt};
}

// input (everything is a fact already read for ONE canonical Film; each reader failure is passed as `{unavailable:true}`, never thrown into a default):
//   identity    {verdict, ...}                      ADR 0216 verdict of the canonical id (redirects are followed by the resolver; `survivor` is informational here)
//   metadata    {unavailable:true} | {row:null|{poster}}   the `film_metadata` row; `row:null` is "no metadata row"
//   provenance  {unavailable:true} | {row:null|{tier,explicitNull?}}   the `film_metadata_field` poster row; `explicitNull` is explicit-null provenance, `tier` is owner | automatic | released
//   state       {unavailable:true} | {filmPart:null|{status}}   the Film's `film` part row; `identity_disagreement` is the typed identity review block
//   negative    legacy-shaped or typed negative record, `undefined` when none, `{unreadable:true}` when it could not be read
//   nowMs       caller's clock (the helper never reads one)
export function canonicalPosterVerdict(input={}){
 const gate=identityGate(input.identity);
 if(gate)return gate;
 const {metadata,provenance,state,negative,nowMs}=input;
 if(!metadata||metadata.unavailable===true||(metadata.row!==null&&typeof metadata.row!=='object'))return verdict('unknown','metadata_unavailable');
 const locked=provenance&&provenance.unavailable!==true&&provenance.row?.tier==='owner';
 const review=state&&state.unavailable!==true&&state.filmPart?.status==='identity_disagreement';
 const stored=metadata.row?metadata.row.poster:undefined;
 if(usablePosterUrl(stored))return {...verdict('present','stored',{value:stored,locked}),...(review?{identityReview:true}:{})};
 // From here there is no usable value; what that means depends only on proof.
 const disposition=negativeDisposition(negative,nowMs);
 // A failed state read must not turn into "actionable": the identity review block could be hiding behind it.
 const stateUnread=!state||state.unavailable===true;
 const negativeField=review?{kind:'identity_review',reason:'identity_disagreement'}:stateUnread?{kind:'unreadable',reason:'state_unavailable'}:disposition;
 if(stored!=null&&stored!==''&&typeof stored==='string')return verdict('unknown','value_not_usable_url',{locked,negative:negativeField});
 if(stored!=null&&typeof stored!=='string')return verdict('unknown','value_wrong_type',{locked,negative:negativeField});
 if(!provenance||provenance.unavailable===true)return verdict('unknown','provenance_unavailable',{negative:negativeField});
 if(provenance.row?.explicitNull===true)return verdict('missing','explicit_null',{locked,negative:negativeField});
 return verdict('unknown',metadata.row?'null_unproved':'no_metadata_row',{locked,negative:negativeField});
}
