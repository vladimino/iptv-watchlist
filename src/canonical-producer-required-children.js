// AIR-817 / ADR 0269. One helper for the required children of a film_identity obligation,
// epg_commit.requires, repair-lite settlement, and peopleOf emission of film_credits.
// EPG_FILM_CREDITS_RETIRED is a code constant, not a feature flag. Live remains false:
// film_credits is still emitted and still listed until the separate production GO flips it
// together with requires, repair-lite and settlement (ADR 0269 Recovery step 2). Occupancy
// resolution (Decision 4) is independent and may be live while this stays false.

export const EPG_FILM_CREDITS_RETIRED=false;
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
