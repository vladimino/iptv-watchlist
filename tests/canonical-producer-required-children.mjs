// AIR-817 / ADR 0269: the required-child helper is one slice for epg_commit.requires, repair-lite settlement and peopleOf emission.
// Live: EPG_FILM_CREDITS_RETIRED is false, so film_credits stays required and emitted. The production GO flips that one constant. Not a feature flag.
import assert from 'node:assert/strict';
import {PRODUCER_WIRING} from '../src/canonical-producers.js';
import {
 EPG_FILM_CREDITS_RETIRED,EPG_IDENTITY_REQUIRED_AFTER_CREDITS_RETIREMENT,EPG_IDENTITY_REQUIRED_LIVE,
 childKindBlocksIdentitySettle,emitEpgFilmCredits,identityRequiredChildren,planPersonUnitsForIdentity,
} from '../src/canonical-producer-required-children.js';

assert.equal(EPG_FILM_CREDITS_RETIRED,false,'production retirement is a later GO, not this slice');
assert.deepEqual(EPG_IDENTITY_REQUIRED_LIVE,['film_facts','person_mutation','person_state','film_credits']);
assert.deepEqual(EPG_IDENTITY_REQUIRED_AFTER_CREDITS_RETIREMENT,['film_facts','person_mutation','person_state']);
assert.ok(!EPG_IDENTITY_REQUIRED_AFTER_CREDITS_RETIREMENT.includes('film_credits'));
assert.deepEqual(identityRequiredChildren(),EPG_IDENTITY_REQUIRED_LIVE);
assert.equal(emitEpgFilmCredits(),true);
const wiring=PRODUCER_WIRING.find(item=>item.name==='epg_commit');
assert.deepEqual([...wiring.requires],identityRequiredChildren(),'epg_commit.requires is the helper live set');
for(const kind of identityRequiredChildren())assert.equal(childKindBlocksIdentitySettle(kind),true,kind);
assert.equal(childKindBlocksIdentitySettle('film_credits'),true);
assert.equal(childKindBlocksIdentitySettle('other'),false);
const units=[{kind:'person_mutation',id:'person:a'},{kind:'film_credits',id:'film:1'},{kind:'person_state',id:'person:a'}];
assert.deepEqual(planPersonUnitsForIdentity({units}),units,'live emission keeps film_credits');
assert.deepEqual(planPersonUnitsForIdentity({units:null}),[]);
console.log('canonical-producer-required-children: ok');
