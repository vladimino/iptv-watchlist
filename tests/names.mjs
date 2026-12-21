import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';

// AIR-766 / ADR 0236 S9: the static Person-name dictionary is retired. Tests use independent fixtures; the live file, build embed, overlay and Chris Pratt hardcode must not return.
assert.equal(fs.existsSync('data/person-names.json'), false, 'data/person-names.json is deleted after O4 replacement is active');
assert.doesNotMatch(fs.readFileSync('build.mjs', 'utf8'), /person-names\.json|PERSON_NAME_DICTIONARY/);
assert.doesNotMatch(fs.readFileSync('src/sources.js', 'utf8'), /\bPERSON_NAME_DICTIONARY\b|REVIEWED_PEOPLE\[|applyReviewedPerson|actor\/chris-pratt/);
assert.doesNotMatch(fs.readFileSync('src/worker.js', 'utf8'), /applyReviewedPerson/);
assert.doesNotMatch(fs.readFileSync('src/admin/read.js', 'utf8'), /\bREVIEWED_PEOPLE\b/);
assert.doesNotMatch(fs.readFileSync('src/domain/canonical-person.js', 'utf8'), /withVerifiedNames/);
assert.doesNotMatch(fs.readFileSync('src/canonical-person-state.js', 'utf8'), /authority IN \('dictionary','owner'\)/);

const fixture = JSON.parse(fs.readFileSync('tests/fixtures/person-names-sample.json', 'utf8'));
assert.ok(Array.isArray(fixture) && fixture.length >= 2);
const ctx = vm.createContext({FILM_TITLE_DICTIONARY: [], Date, Map, Set, JSON, Object, URL, URLSearchParams, AbortSignal, structuredClone, fetch: async () => ({ok: true, json: async () => ({results: {bindings: []}})})});
vm.runInContext(fs.readFileSync('src/domain/film-person.js', 'utf8') + '\n' + fs.readFileSync('src/sources.js', 'utf8'), ctx);
assert.equal(typeof ctx.applyReviewedPerson, 'undefined');
const films = fixture.map(p => ({actors: [{id: p.id, original: p.original, name: p.original}], directors: []}));
const result = ctx.reviewedPeople({films});
for (let i = 0; i < fixture.length; i++) {
  const p = result.films[i].actors[0];
  assert.equal(p.name, fixture[i].original, 'reviewedPeople no longer stamps dictionary Person names');
  assert.equal(p.original, fixture[i].original);
}
console.log('Person dictionary retirement (names): no file, no overlay, fixture-only.');
