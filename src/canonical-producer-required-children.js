// AIR-817 / ADR 0269. One helper for the required children of a film_identity obligation,
// epg_commit.requires, repair-lite settlement, and peopleOf emission of film_credits.
// EPG_FILM_CREDITS_RETIRED is a code constant, not a feature flag. Recovery step 2
// (owner GO 21 Dec 2026) sets it true so film_credits leaves requires, repair-lite
// settlement and peopleOf emission together. Catalog Enrichment remains the automatic
// Film-credits writer. Stored credits stay (add-only). Person units stay.

export const EPG_FILM_CREDITS_RETIRED=true;
// AIR-818 / ADR 0244 D8c. While false (the shipped value) filmFactsOf copies the published
// document's `metadata` and `sync` clocks into the EPG film_facts input. Flipping it is the
// owner-gated retirement (docs/runbooks/epg-film-metadata-retirement.md); merging this is not.
// The film_facts child stays either way (title and identity facts), so no required-children,
// settlement or coverage predicate depends on it.
export const EPG_FILM_METADATA_RETIRED=false;
export const EPG_IDENTITY_REQUIRED_LIVE=Object.freeze(['film_facts','person_mutation','person_state','film_credits']);
export const EPG_IDENTITY_REQUIRED_AFTER_CREDITS_RETIREMENT=Object.freeze(['film_facts','person_mutation','person_state']);

export function identityRequiredChildren(){
 return EPG_FILM_CREDITS_RETIRED?EPG_IDENTITY_REQUIRED_AFTER_CREDITS_RETIREMENT:EPG_IDENTITY_REQUIRED_LIVE;
}
export function emitEpgFilmCredits(){
 return !EPG_FILM_CREDITS_RETIRED;
}
export function childKindBlocksIdentitySettle(kind){
 if(kind==='film_credits')return emitEpgFilmCredits();
 return identityRequiredChildren().includes(kind);
}
export function planPersonUnitsForIdentity({units}={}){
 const list=Array.isArray(units)?units:[];
 if(emitEpgFilmCredits())return list;
 return list.filter(unit=>unit&&unit.kind!=='film_credits');
}
