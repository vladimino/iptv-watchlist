import fs from 'node:fs';
import assert from 'node:assert/strict';
import {reviewedWrite, replacesStored, upsertOverwrites, dimensionParams} from '../src/canonical-person-state.js';
import {aiEligible, candidateOfFact, mayReplace, RANK} from '../src/person-enrichment-plan.js';

// AIR-766 / ADR 0236 S9 acceptance: dictionary is not a live Person authority. The O3 compatibility projection stays (AIR-980 inventory: `person`/`film_person_credit` still have live consumers).
const src = file => fs.readFileSync(file, 'utf8');
assert.equal(fs.existsSync('data/person-names.json'), false);
assert.doesNotMatch(src('build.mjs'), /person-names\.json|PERSON_NAME_DICTIONARY/);
assert.doesNotMatch(src('src/sources.js'), /\bPERSON_NAME_DICTIONARY\b|REVIEWED_PEOPLE\[|applyReviewedPerson|chris-pratt/);
assert.doesNotMatch(src('src/worker.js'), /applyReviewedPerson|Person names stay on the reviewed dictionary/);
assert.doesNotMatch(src('src/admin/read.js'), /\bREVIEWED_PEOPLE\b/);
assert.doesNotMatch(src('scripts/snapshot-store.mjs'), /person-names\.json/);
// AIR-980: the dead Person static-dictionary input channel (personNames / personNameIndex / personOverrides / facts.dictionary) and the refusal-only projection-retire stub are gone.
for (const file of ['src/domain/film-person-reader.js', 'src/domain/film-person-backfill.js', 'src/enrichment-projection.js', 'src/admin/read.js', 'scripts/snapshot-store.mjs', 'scripts/lifecycle-parity.mjs']) {
  assert.doesNotMatch(src(file), /personOverrides|personNameIndex|personOverridesFromSource|\bpersonNames:|store\.personNames|dictionary:null/, file);
}
// Film titles keep their reviewed dictionary (data/film-titles.json); the Person half of the lifecycle contract has no dictionary fact at all.
const lifecycle = src('src/domain/film-person.js');
const between = (from, to) => lifecycle.slice(lifecycle.indexOf(from), lifecycle.indexOf(to));
for (const half of [between('function personLocalization(', 'function fingerprintState('), between('function personView(', 'function preferredTitle(')]) {
  assert.ok(half.length > 100);
  assert.doesNotMatch(half, /dictionary/i);
}
// AIR-980: the dormant O5 demotion operator is deleted and must not return (no reimport of the operator, its wrapper or its cause).
for (const gone of ['src/person-dictionary-demotion.js', 'scripts/person-dictionary-demotion-production.mjs', 'tests/person-dictionary-demotion.mjs', 'tests/person-dictionary-demotion-production.mjs']) assert.equal(fs.existsSync(gone), false, gone + ' is retired');
const runtimeFiles = fs.readdirSync('src').map(name => 'src/' + name).concat(fs.readdirSync('scripts').map(name => 'scripts/' + name), ['build.mjs', 'package.json']).filter(file => fs.statSync(file).isFile());
for (const file of runtimeFiles) assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /person-dictionary-demotion/, file + ' must not reimport the retired operator');
// AIR-1003: the drain still READS the `dictionary_demotion` signals the executed operation stored (demoted Persons first). That reader is the one place allowed to name the cause; nothing emits it any more.
assert.deepEqual(runtimeFiles.filter(file => /dictionary_demotion/.test(fs.readFileSync(file, 'utf8'))), ['src/person-enrichment-store.js'], 'only the AIR-1003 read side names the demotion cause');
assert.doesNotMatch(src('src/canonical-person-shadow.js'), /person-names\.json|PERSON_NAME_DICTIONARY|REVIEWED_PEOPLE/);
assert.match(src('src/canonical-person-shadow.js'), /stateShadowStatements|person_record/, 'O3 compatibility projection remains (AIR-980: its replacement is the separate AIR-964 work)');
assert.doesNotMatch(src('src/canonical-person-state.js'), /UPDATE person_dimension SET.*dictionary|person_changed/);
assert.match(src('src/canonical-dictionary-producer.js'), /writeFilmFacts/, 'Film-title dictionary is out of scope');
assert.doesNotMatch(src('src/canonical-dictionary-producer.js'), /person-names\.json/);

const loc = (over = {}) => ({dimension: 'localization', status: 'reviewed', updatedAt: 't', source: 'owner', sourceVersion: 'owner', provenance: {authority: 'owner'}, value: 'Own', nextAction: 'keep_reviewed', ...over});
assert.equal(reviewedWrite(loc()), true);
assert.equal(reviewedWrite(loc({source: 'dictionary', provenance: {authority: 'dictionary'}, value: 'Dict'})), false);
assert.equal(replacesStored({status: 'reviewed', authority: 'dictionary'}, loc({source: 'dictionary', provenance: {authority: 'dictionary'}})), false);
assert.equal(upsertOverwrites({status: 'reviewed', authority: 'dictionary', value: 'Dict'}, dimensionParams('person:x', loc({source: 'dictionary', provenance: {authority: 'dictionary'}, value: 'Other'}), 'localization')), false);
assert.equal(upsertOverwrites({status: 'reviewed', authority: 'owner', value: 'Own'}, dimensionParams('person:x', loc({value: 'Own2'}), 'localization')), true);

const bridgeFact = {origin: 'dimension', status: 'reviewed', authority: 'dictionary', source: 'dictionary', value: 'Крис Прэтт', recordId: 'person:actor/x'};
// AIR-980: the stored historical bridge is retired; a dictionary-era row is no name and stays eligible for enrichment.
assert.equal(candidateOfFact(bridgeFact), null);
assert.equal(candidateOfFact({...bridgeFact, status: 'provisional', authority: null, provenance: {authority: 'bridge', demotedFrom: 'dictionary'}}), null);
assert.equal(RANK.bridge, undefined);
const ai = {value: 'Крис Прэтт', source: 'ai', kind: 'ru_translation', validated: true};
assert.equal(mayReplace(bridgeFact, ai), true);
const history = {cohort: 'history', keys: {tmdb_person: null, wikidata: null}, lookups: {}, original: 'Chris Pratt', inputDigest: 'd'};
assert.equal(aiEligible({...history, effectiveFact: bridgeFact}).eligible, true);
const ownerFact = {origin: 'dimension', status: 'reviewed', authority: 'owner', source: 'owner', value: 'Владелец', recordId: 'person:actor/x'};
assert.equal(candidateOfFact(ownerFact).source, 'owner');
assert.equal(aiEligible({...history, effectiveFact: ownerFact}).reason, 'sufficient_name');

console.log('Person dictionary retirement: build/runtime/admin/offline inputs gone; owner-only privilege; dictionary-era rows are no name (AIR-980 bridge retired); O5 operator deleted; O3 projection kept.');
