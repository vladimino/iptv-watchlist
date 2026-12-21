// AIR-817 / ADR 0269 Recovery step 2: EPG_FILM_CREDITS_RETIRED is true, so film_credits
// leaves epg_commit.requires, repair-lite settlement and peopleOf emission together.
// Not a feature flag. Catalog Enrichment keeps FILM_CREDITS_OPERATION. Stored extras stay.
import assert from 'node:assert/strict';
import {PRODUCER_OPERATIONS,PRODUCER_WIRING} from '../src/canonical-producers.js';
import {
 EPG_FILM_CREDITS_RETIRED,EPG_IDENTITY_REQUIRED_AFTER_CREDITS_RETIREMENT,EPG_IDENTITY_REQUIRED_LIVE,
 childKindBlocksIdentitySettle,emitEpgFilmCredits,identityRequiredChildren,planPersonUnitsForIdentity,
} from '../src/canonical-producer-required-children.js';

assert.equal(EPG_FILM_CREDITS_RETIRED,true,'Recovery step 2 retires the EPG film_credits child');
assert.deepEqual(EPG_IDENTITY_REQUIRED_LIVE,['film_facts','person_mutation','person_state','film_credits']);
assert.deepEqual(EPG_IDENTITY_REQUIRED_AFTER_CREDITS_RETIREMENT,['film_facts','person_mutation','person_state']);
assert.ok(!EPG_IDENTITY_REQUIRED_AFTER_CREDITS_RETIREMENT.includes('film_credits'));
assert.deepEqual(identityRequiredChildren(),EPG_IDENTITY_REQUIRED_AFTER_CREDITS_RETIREMENT);
assert.equal(emitEpgFilmCredits(),false);
const wiring=PRODUCER_WIRING.find(item=>item.name==='epg_commit');
assert.deepEqual([...wiring.requires],identityRequiredChildren(),'epg_commit.requires is the helper retired set');
assert.ok(!wiring.requires.includes('film_credits'));
for(const kind of ['film_facts','person_mutation','person_state'])assert.equal(childKindBlocksIdentitySettle(kind),true,kind);
assert.equal(childKindBlocksIdentitySettle('film_credits'),false,'a missing film_credits unit does not block identity settle');
assert.equal(childKindBlocksIdentitySettle('other'),false);
const units=[{kind:'person_mutation',id:'person:a'},{kind:'film_credits',id:'film:1'},{kind:'person_state',id:'person:a'}];
assert.deepEqual(planPersonUnitsForIdentity({units}),[{kind:'person_mutation',id:'person:a'},{kind:'person_state',id:'person:a'}],'retired emission drops film_credits and keeps Person units');
assert.deepEqual(planPersonUnitsForIdentity({units:null}),[]);
assert.ok(PRODUCER_OPERATIONS.has('film_credits'),'C1 still registers the film_credits operation');
console.log('canonical-producer-required-children: ok');
