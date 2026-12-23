// AIR-755 (ADR 0236 card S4): the inventory of every SQL writer of the four legacy Person/credit tables. A writer outside a known class fails this test,
// so a new standing writer cannot bypass the identity-first shadow unnoticed. Offline source scan only.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const TABLES = ['person', 'person_external_id', 'person_alias', 'film_person_credit'];
const WRITE = new RegExp('(INSERT INTO|UPDATE|DELETE FROM|REPLACE INTO)\\s+(' + TABLES.join('|') + ')\\b', 'g');
// class -> files. `shadowed` writers append the Person shadow to their own batch; the others have a stated reason not to.
const CLASSES = {
  shadowed: ['src/canonical-mutations.js', 'src/canonical-person-state.js'],
  'S2 membership writer (splits mint a legacy Person for a new holder; ADR 0236 decision 7)': ['src/canonical-person-membership.js'],
  'operator script (offline or owner-run; guarded when the person schema exists)': ['scripts/tmdb-watchlist-credits.mjs', 'scripts/local-d1.mjs', 'scripts/epg-producer-m2b-synthetic.mjs'],
  'synthetic offline measurement (AIR-1023; builds a disposable local D1, no production operation)': ['scripts/air-1023-admin-live-workerd.mjs'],
  'synthetic offline measurement (AIR-1024; builds a disposable local D1, no production operation)': ['scripts/air-1024-admin-live-routes-workerd.mjs'],
  'synthetic offline measurement (AIR-1025; builds a disposable local D1, no production operation)': ['scripts/air-1025-admin-live-person-workerd.mjs'],
  'synthetic offline measurement (AIR-1031; builds a disposable local D1, no production operation)': ['scripts/air-1031-admin-archive-preview-workerd.mjs'],
  'synthetic offline measurement (AIR-1026; builds a disposable local D1, no production operation)': ['scripts/air-1026-admin-all-catalogue-workerd.mjs'],
  'synthetic offline measurement (AIR-1027; builds a disposable local D1, no production operation)': ['scripts/air-1027-review-workerd.mjs'],
  'synthetic offline measurement (AIR-1028; builds a disposable local D1, no production operation)': ['scripts/air-1028-health-workerd.mjs'],
  'synthetic offline measurement (AIR-1030; builds a disposable local D1, no production operation)': ['scripts/air-1030-limbo-workerd.mjs'],
  'O5 dictionary demotion (AIR-767; dormant GO-gated; retains person_alias provenance, does not mint identity; Worker does not import it)': ['src/person-dictionary-demotion.js'],
};
const known = new Map(Object.entries(CLASSES).flatMap(([name, files]) => files.map(file => [file, name])));

const walk = dir => fs.readdirSync(dir, {withFileTypes: true}).flatMap(entry => {
  const full = path.join(dir, entry.name);
  return entry.isDirectory() ? walk(full) : /\.(m?js)$/.test(entry.name) ? [full] : [];
});
const found = new Map();
for (const file of [...walk('src'), ...walk('scripts')]) {
  const text = fs.readFileSync(file, 'utf8');
  const matches = [...text.matchAll(WRITE)];
  if (matches.length) found.set(file.split(path.sep).join('/'), matches.length);
}
for (const file of found.keys()) assert.ok(known.has(file), file + ' writes a legacy Person/credit table but is in no writer class: add the shadow or classify it with a reason');
for (const file of known.keys()) assert.ok(found.has(file), file + ' is classified as a writer but no longer writes: remove it from the inventory');

// The shadowed class must really carry the hook for each of its three writers, and the Worker bundle must reach it.
const mutations = fs.readFileSync('src/canonical-mutations.js', 'utf8');
for (const hook of ['personShadowStatements(', 'creditShadowStatements(', 'mergeFilmShadowStatements(']) assert.ok(mutations.includes(hook), hook + ' is not called by its writer');
// The receipted person_state writer carries its own alias mirror and holder revision (review P1 #3).
assert.ok(fs.readFileSync('src/canonical-person-state.js', 'utf8').includes('stateShadowStatements('), 'recordPersonState must append the state shadow');
// The operator script that can still write credits refuses to run its apply while the person schema exists (it has no shadow).
const script = fs.readFileSync('scripts/tmdb-watchlist-credits.mjs', 'utf8');
assert.ok(/canonical_person_schema/.test(script), 'tmdb-watchlist-credits --apply must fail closed once the person schema exists');
// The behavioral inventory (every standing entry point driven and the legacy authority compared with the shadow fact by fact) lives in the shadow test.
assert.ok(fs.readFileSync('tests/canonical-person-writers-shadow.mjs', 'utf8').includes('5d. integrated parity'), 'the behavioral parity proof must exist next to the file inventory');
console.log('canonical person writer inventory (AIR-755): every standing writer is shadowed or classified: ' + [...found].map(([file, n]) => file + '=' + n).join(', '));
