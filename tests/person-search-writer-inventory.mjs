// AIR-982 S2 (ADR 0270 decision 3): the PERMANENT writer-inventory test of the derived Person search index, mirroring tests/film-search-writer-inventory.mjs (ADR 0243).
// Every SQL statement under src/ and scripts/ that writes `person_dimension`, `person_localization_source`, `person_record_alias`, `person_record`, `person_alias`, `person_redirect`, `person_merge` or
// `person_merge_member` (also a statement whose table name is a template placeholder) must be on the list below with its exact count and a disposition:
//   covered   the site's writer maintains the Person term unit through src/person-search-index-writer.js in the SAME fenced batch (the file must import the seam and CALL its planner);
//   producer  the site is a statement PRODUCER (a shared builder): it executes nothing; every file that calls the producer is listed in PRODUCER_CALLERS and must call the seam planner;
//   exempt    the site changes no name input of any Person unit and no membership, with the reason stated.
// There is no `pending` state: this slice closes the inventory. A new or removed site, a changed count, an unlisted file, a covered file without the seam, a producer caller without the seam, or a second
// writer of the derived tables fails CI. The scan reads text; a table name built by concatenation is outside it, which is why placeholders are matched explicitly and the list is reviewed with every writer change.
import assert from 'node:assert/strict';
import fs from 'node:fs';

const TABLES = 'person_record_alias|person_localization_source|person_dimension|person_redirect|person_record|person_alias|person_merge_member|person_merge';
const WRITE = new RegExp('(INSERT\\s+(?:OR\\s+\\w+\\s+)?INTO|REPLACE\\s+INTO|UPDATE|DELETE\\s+FROM)\\s+(' + TABLES + ')\\b(?!_)', 'gi');
const DYNAMIC = /(INSERT\s+(?:OR\s+\w+\s+)?INTO|REPLACE\s+INTO|UPDATE|DELETE\s+FROM)\s+\$\{\s*([A-Za-z_.]+)\s*\}/gi;
const verbOf = text => text.toUpperCase().replace(/\s+/g, ' ').replace(/^INSERT OR \w+ INTO$/, 'INSERT INTO');
const covered = test => ({disposition: 'covered', test});
const producer = reason => ({disposition: 'producer', reason});
const exempt = reason => ({disposition: 'exempt', reason});
const SCRIPT = exempt('offline tooling: builds scratch or local databases for tests, benchmarks and local development; never a production runtime writer');
const W = 'tests/person-search-index-writers.mjs';
const NO_NAME = 'writes only the merge LEDGER or a redirect: no name input of a record changes; the membership move itself (the person_record holder UPDATE) is covered in this same file and rewrites both units in the same batch';
const INVENTORY = [
  ['src/canonical-mutations.js', 'person_alias', 'INSERT INTO', 1, covered(W)],
  ['src/canonical-person-key.js', 'person_record', 'INSERT INTO', 1, producer('recordWriteStatements builds the admission rows; executed only by its callers')],
  ['src/canonical-person-key.js', 'person_record_alias', 'INSERT INTO', 1, producer('recordWriteStatements builds the alias rows; executed only by its callers')],
  ['src/canonical-person-shadow.js', 'person_record', 'INSERT INTO', 1, producer('the set-based admission of credit and Person shadows; executed only by mutateFilm, mergeFilms and mutatePerson')],
  ['src/canonical-person-shadow.js', 'person_record_alias', 'INSERT INTO', 2, producer('the legacy-alias mirror of the shadow statements; executed only by their callers')],
  ['src/canonical-person-shadow.js', 'person_redirect', 'INSERT INTO', 2, exempt('a redirect from a legacy id to its holder; no name input, no membership change')],
  ['src/canonical-person-membership.js', 'person_record', 'UPDATE', 3, covered(W)], // S6b-1: the id-restoring revert (revertMerge) moves records back and rewrites every involved unit in the same batch (tests/canonical-person-owner-merge.mjs: units equal the unit rebuilt from authority after the undo)
  ['src/canonical-person-membership.js', 'person_merge', 'INSERT INTO', 3, exempt(NO_NAME)],
  ['src/canonical-person-membership.js', 'person_merge', 'UPDATE', 2, exempt(NO_NAME)],
  ['src/canonical-person-membership.js', 'person_merge_member', 'INSERT INTO', 3, exempt(NO_NAME)],
  ['src/canonical-person-membership.js', 'person_redirect', 'INSERT INTO', 1, exempt(NO_NAME)],
  ['src/canonical-person-membership.js', 'person_redirect', 'UPDATE', 2, exempt(NO_NAME)],
  ['src/canonical-person-membership.js', 'person_redirect', 'DELETE FROM', 1, exempt(NO_NAME)],
  ['src/canonical-person-state.js', 'person_dimension', 'INSERT INTO', 2, covered(W)],
  ['src/canonical-person-state.js', 'person_dimension', 'DELETE FROM', 1, exempt("deletes only dimensions other than 'localization' (identity); the name inputs are the localization row, the source rows and the name aliases")],
  ['src/canonical-person-state.js', 'person_alias', 'INSERT INTO', 2, covered(W)],
  ['src/person-dictionary-demotion.js', 'person_dimension', 'UPDATE', 1, covered('tests/person-search-index-demotion.mjs')],
  ['src/person-dictionary-demotion.js', 'person_alias', 'INSERT INTO', 1, exempt('the legacy person_alias row of a demoted dictionary name: the index reads person_record_alias, which this operator does not write')],
  ['src/person-dictionary-demotion.js', 'person_alias', 'UPDATE', 1, exempt('re-labels the provenance of the legacy person_alias row (authority bridge): not a name input of the index, see above')],
  ['src/person-enrichment-writer.js', 'person_localization_source', 'INSERT INTO', 1, covered('tests/person-search-index-enrichment.mjs')],
  ['src/person-enrichment-writer.js', 'person_record_alias', 'INSERT INTO', 1, covered('tests/person-search-index-enrichment.mjs')],
  ['scripts/canonical-person-v1-scale-measure.mjs', 'person_record', 'INSERT INTO', 1, SCRIPT],
  ['scripts/canonical-person-v1-scale-measure.mjs', 'person_record_alias', 'INSERT INTO', 1, SCRIPT],
  ['scripts/canonical-person-v1-scale-measure.mjs', 'person_redirect', 'INSERT INTO', 1, SCRIPT],
  ['scripts/air-1023-admin-live-workerd.mjs', 'person_record', 'INSERT INTO', 1, SCRIPT],
  ['scripts/air-1023-admin-live-workerd.mjs', 'person_record_alias', 'INSERT INTO', 1, SCRIPT],
  ['scripts/air-1024-admin-live-routes-workerd.mjs', 'person_record', 'INSERT INTO', 1, SCRIPT],
  ['scripts/air-1024-admin-live-routes-workerd.mjs', 'person_record_alias', 'INSERT INTO', 1, SCRIPT],
  ['scripts/air-1025-admin-live-person-workerd.mjs', 'person_localization_source', 'INSERT INTO', 1, SCRIPT],
  ['scripts/air-1025-admin-live-person-workerd.mjs', 'person_record', 'INSERT INTO', 1, SCRIPT],
  ['scripts/air-1025-admin-live-person-workerd.mjs', 'person_record_alias', 'INSERT INTO', 1, SCRIPT],
  ['scripts/air-1031-admin-archive-preview-workerd.mjs', 'person_localization_source', 'INSERT INTO', 1, SCRIPT],
  ['scripts/air-1031-admin-archive-preview-workerd.mjs', 'person_record', 'INSERT INTO', 1, SCRIPT],
  ['scripts/air-1031-admin-archive-preview-workerd.mjs', 'person_record_alias', 'INSERT INTO', 1, SCRIPT],
  ['scripts/air-1026-admin-all-catalogue-workerd.mjs', 'person_record', 'INSERT INTO', 1, SCRIPT],
  ['scripts/air-1026-admin-all-catalogue-workerd.mjs', 'person_record_alias', 'INSERT INTO', 1, SCRIPT],
  ['scripts/air-1026-admin-all-catalogue-workerd.mjs', 'person_localization_source', 'INSERT INTO', 1, SCRIPT],
  ['scripts/air-1027-review-workerd.mjs', 'person_record', 'INSERT INTO', 1, SCRIPT],
  ['scripts/air-1027-review-workerd.mjs', 'person_record_alias', 'INSERT INTO', 1, SCRIPT],
  ['scripts/air-1028-health-workerd.mjs', 'person_record_alias', 'INSERT INTO', 1, SCRIPT],
  ['scripts/air-1028-health-workerd.mjs', 'person_record', 'INSERT INTO', 1, SCRIPT],
  ['scripts/air-1030-limbo-workerd.mjs', 'person_record_alias', 'INSERT INTO', 1, SCRIPT],
  ['scripts/air-1030-limbo-workerd.mjs', 'person_record', 'INSERT INTO', 1, SCRIPT],
  ['scripts/epg-producer-m2b-synthetic.mjs', 'person_alias', 'INSERT INTO', 1, SCRIPT],
  ['scripts/local-d1.mjs', 'person_dimension', 'INSERT INTO', 1, SCRIPT],
  ['scripts/tmdb-watchlist-credits.mjs', 'person_alias', 'INSERT INTO', 1, SCRIPT],
];
const DYNAMIC_INVENTORY = [
  ['src/localization-sources.js', 'spec.table', 'INSERT INTO', 1, covered('tests/person-search-index-writers.mjs')],
  ['scripts/canonical-person-v1-scale-measure.mjs', 'table', 'INSERT INTO', 1, SCRIPT],
  ['scripts/air-854-availability-providers-workerd.mjs', 'table', 'INSERT INTO', 1, SCRIPT], // reaches no Person table
  ['scripts/air-855-enrichment-availability-workerd.mjs', 'into', 'INSERT INTO', 1, SCRIPT], // reaches no Person table
  ['scripts/air-857-admin-availability-workerd.mjs', 'table', 'INSERT INTO', 1, SCRIPT], // reaches no Person table
  ['scripts/film-search-r2-harness.mjs', 'tableName', 'INSERT INTO', 1, SCRIPT],
  ['scripts/film-search-r2-harness.mjs', 'name', 'UPDATE', 1, SCRIPT],
];
// Producers (shared statement builders) and the files that call them. Each caller must import the seam and call its planner in the same file.
const PRODUCER_CALLERS = {
  recordWriteStatements: ['src/canonical-person-evidence-writer.js', 'src/canonical-person-shadow.js'],
  personShadowStatements: ['src/canonical-mutations.js', 'src/canonical-person-shadow.js'],
  creditShadowStatements: ['src/canonical-mutations.js'],
  mergeFilmShadowStatements: ['src/canonical-mutations.js'],
  stateShadowStatements: ['src/canonical-person-state.js'],
};

const files = [];
for (const dir of ['src', 'scripts']) {
  const walk = path => fs.readdirSync(path, {withFileTypes: true}).forEach(entry => {
    const file = path + '/' + entry.name;
    if (entry.isDirectory()) return walk(file);
    if (/\.m?js$/.test(entry.name)) files.push(file);
  });
  walk(dir);
}
const found = new Map(), foundDynamic = new Map();
for (const file of files) {
  const text = fs.readFileSync(file, 'utf8');
  for (const m of text.matchAll(WRITE)) { const key = [file, m[2].toLowerCase(), verbOf(m[1])].join('|'); found.set(key, (found.get(key) || 0) + 1); }
  for (const m of text.matchAll(DYNAMIC)) { const key = [file, m[2], verbOf(m[1])].join('|'); foundDynamic.set(key, (foundDynamic.get(key) || 0) + 1); }
}
const listed = new Map(INVENTORY.map(([file, table, verb, count]) => [[file, table, verb].join('|'), count]));
assert.equal(listed.size, INVENTORY.length, 'no duplicate inventory entry');
const show = map => JSON.stringify([...map].sort());
assert.deepEqual([...found].sort(), [...listed].sort(), 'every write of a Person name or membership table is on the inventory with its exact count (add a new site with a disposition)\nfound: ' + show(found) + '\nlisted: ' + show(listed));
// Placeholders: only listed ones may exist. A Film-only helper reaches no Person table, but it must be named here too, so a new Person-capable placeholder cannot slip in.
const dynamicListed = new Map(DYNAMIC_INVENTORY.map(([file, expr, verb, count]) => [[file, expr, verb].join('|'), count]));
for (const [key, count] of foundDynamic) assert.equal(dynamicListed.get(key), count, 'unlisted template-table write: ' + key);
for (const [key, count] of dynamicListed) assert.equal(foundDynamic.get(key), count, 'listed template-table write disappeared or changed: ' + key);

const code = text => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '').replace(/export\s+(?:async\s+)?function\s+\w+/g, '');
const SEAM_CALL = /planPersonSearchMaintenance\(/;
const SEAM_IMPORT = /person-search-index-writer|PersonSearchIndexWriter/;
for (const [file, table, verb, , disposition] of [...INVENTORY, ...DYNAMIC_INVENTORY]) {
  const label = [file, table, verb].join(' ');
  assert.ok(['covered', 'producer', 'exempt'].includes(disposition.disposition), label + ': a disposition (no pending state: the inventory is closed)');
  if (disposition.disposition !== 'covered') { assert.ok(typeof disposition.reason === 'string' && disposition.reason.length > 30, label + ': a reason'); continue; }
  const text = code(fs.readFileSync(file, 'utf8'));
  assert.match(text, SEAM_IMPORT, label + ': a covered file imports the seam');
  assert.match(text, SEAM_CALL, label + ': a covered file CALLS the seam planner, not only imports it');
  assert.ok(fs.existsSync(disposition.test), label + ': the named test exists');
  assert.match(fs.readFileSync(disposition.test, 'utf8'), /parityReport|person_search_term/, label + ': the named test checks the unit against the authority');
}
// Producers: every caller (a call or the shared-definition push) must be on the list and call the seam planner; an unlisted caller fails.
for (const [producerName, callers] of Object.entries(PRODUCER_CALLERS)) {
  const call = new RegExp('(?<![\\w])' + producerName + '\\(');
  const callerFiles = files.filter(file => file.startsWith('src/') && file !== 'src/canonical-person-key.js' && call.test(code(fs.readFileSync(file, 'utf8')))).sort();
  assert.deepEqual(callerFiles, [...callers].sort(), producerName + ': the callers are exactly the listed ones (an unlisted caller must call the seam planner and be added here)');
  for (const file of callers) {
    if (file === 'src/canonical-person-shadow.js') continue; // the producer module composes its own builders; the callers of ITS exports are listed and checked
    const text = code(fs.readFileSync(file, 'utf8'));
    assert.match(text, SEAM_IMPORT, producerName + ' caller ' + file + ': imports the seam');
    assert.match(text, SEAM_CALL, producerName + ' caller ' + file + ': calls the seam planner');
  }
}
// Exemptions never hide a runtime writer of a name input: the src exemptions are exactly these.
const ALL = [...INVENTORY, ...DYNAMIC_INVENTORY];
assert.deepEqual(ALL.filter(entry => entry[4].disposition === 'exempt' && entry[0].startsWith('src/')).map(entry => entry[0] + ' ' + entry[1] + ' ' + entry[2]).sort(), [
  'src/canonical-person-membership.js person_merge INSERT INTO', 'src/canonical-person-membership.js person_merge UPDATE', 'src/canonical-person-membership.js person_merge_member INSERT INTO',
  'src/canonical-person-membership.js person_redirect DELETE FROM', 'src/canonical-person-membership.js person_redirect INSERT INTO', 'src/canonical-person-membership.js person_redirect UPDATE', 'src/canonical-person-shadow.js person_redirect INSERT INTO',
  'src/canonical-person-state.js person_dimension DELETE FROM', 'src/person-dictionary-demotion.js person_alias INSERT INTO', 'src/person-dictionary-demotion.js person_alias UPDATE',
]);
// The seam alone writes the derived tables (S3's reconciler will go through it or its builder), and the index keeps its inert, marker-free writer contract.
// AIR-982: the owner-only operator writes no unit SQL of its own (it executes the seam's planned statements); its one write of the family is the statement that opens the readiness marker.
const OPERATOR = 'src/person-search-index-operator.js';
assert.deepEqual(fs.readFileSync(OPERATOR, 'utf8').replace(/\/\/.*$/gm, '').match(/(INSERT\s+INTO|DELETE\s+FROM|UPDATE|REPLACE\s+INTO)\s+person_search_\w+/gi), ['UPDATE person_search_state'], OPERATOR + ' writes only the marker');
for (const file of files.filter(f => f.startsWith('src/') && f !== OPERATOR && f !== 'src/person-search-index-writer.js' && f !== 'src/domain/person-search-index.js')) {
  assert.equal(/(INSERT\s+INTO|DELETE\s+FROM|UPDATE|REPLACE\s+INTO)\s+person_search_(term|sort|state)/i.test(fs.readFileSync(file, 'utf8')), false, file + ' writes a derived index table outside the seam');
}
assert.equal(/(FROM|INTO|UPDATE|JOIN)\s+person_search_state/i.test(fs.readFileSync('src/person-search-index-writer.js', 'utf8').replace(/\/\/.*$/gm, '')), false, 'a writer never consults the reader marker (ADR 0270: the marker gates the reader)');
const sites = list => list.reduce((sum, entry) => sum + entry[3], 0);
const by = name => ALL.filter(entry => entry[4].disposition === name);
console.log('person-search-writer-inventory: ' + ALL.length + ' entries / ' + sites(ALL) + ' SQL sites; covered ' + by('covered').length + '/' + sites(by('covered')) + ', producer ' + by('producer').length + '/' + sites(by('producer')) + ', exempt ' + by('exempt').length + '/' + sites(by('exempt')) + '; pending 0 (closed)');
console.log('person-search-writer-inventory: ok');
