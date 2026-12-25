// AIR-808 (ADR 0243 decision 3 and section 8, S3): the PERMANENT writer-inventory test of the derived Film search index.
// Every SQL statement under src/ and scripts/ that writes `film`, `film_alias`, `film_redirect`, `film_dimension`, `film_localization_source` or `owner_review_entry`
// (including a statement whose table name is a template placeholder) must be on the list below, with its exact count and a disposition:
//   covered  the site builds the index unit through src/film-search-index-writer.js in the same fenced batch (the file must import the seam);
//   exempt   the site changes no input of the index (no name input, no title authority input), with the reason stated;
//   pending  the site is NOT yet on the seam. Allowed ONLY while AIR-808 delivers its inert slices; each names its slice. The inventory is CLOSED when no entry is pending.
// A new or removed site, a changed count, an unlisted file, or a `covered` file without the seam fails CI. When AIR-775 (ADR 0241) replaces the admission writers its commit
// must keep the entries covered or this test fails, so coverage persists across that replacement. The scan reads text: a table name built by string concatenation is outside it,
// which is why dynamic placeholders are matched explicitly and the list is reviewed with every writer change.
import assert from 'node:assert/strict';
import fs from 'node:fs';

const TABLES = 'film_alias|film_redirect|film_localization_source|owner_review_entry|film_dimension|film';
const WRITE = new RegExp('(INSERT\\s+(?:OR\\s+\\w+\\s+)?INTO|REPLACE\\s+INTO|UPDATE|DELETE\\s+FROM)\\s+(' + TABLES + ')\\b(?!_)', 'gi');
const DYNAMIC = /(INSERT\s+(?:OR\s+\w+\s+)?INTO|REPLACE\s+INTO|UPDATE|DELETE\s+FROM)\s+\$\{\s*([A-Za-z_.]+)\s*\}/gi;
const verbOf = text => text.toUpperCase().replace(/\s+/g, ' ').replace(/^INSERT OR \w+ INTO$/, 'INSERT INTO');

const P = {S32: 'S3.2 fenced canonical writers (mutateFilm, writeFilmFacts, projection write, localization source writer)', S35: 'S3.5 admission writers (film-admission; ADR 0241 parallel)', S36: 'S3.6 owner apply, revoke and conflict (owner-review-d1)'};
const pending = slice => ({disposition: 'pending', slice});
// covered: the site's writer builds the index unit in its own fenced batch (AIR-808 S3.2b: mutateFilm and writeFilmFacts; S3.2c: recordLocalizationSources and the projection write, through the fenced unit planner); `test` names the test that proves the per-path fence.
const coveredBy = test => ({disposition: 'covered', test});
const exempt = reason => ({disposition: 'exempt', reason});
// AIR-875: the frozen legacy repository (ADR 0218 W2/W3, schema v3/v4 only) and the offline import tools behind verifyImportFence are deleted; their sites are gone from this inventory and the block at the end asserts they cannot reappear.
const SCRIPT = exempt('offline tooling: builds scratch or local databases for tests, benchmarks and local development; never a production runtime writer');
const INVENTORY = [
  // src/canonical-film-writers.js: the identity/original_title upsert and the localization projection row, the effective-title carrier (other dimensions change no name).
  ['src/canonical-film-writers.js', 'film', 'INSERT INTO', 1, coveredBy('tests/film-search-index-unit.mjs')],
  ['src/canonical-film-writers.js', 'film_dimension', 'INSERT INTO', 3, coveredBy('tests/film-search-index-unit.mjs')],
  ['src/canonical-film-writers.js', 'film_dimension', 'UPDATE', 1, coveredBy('tests/film-search-index-unit.mjs')],
  ['src/canonical-film-writers.js', 'film_localization_source', 'INSERT INTO', 1, coveredBy('tests/film-search-index-unit.mjs')],
  // src/canonical-mutations.js: mutateFilm (Film row, aliases) and mergeFilms (copy, delete, redirect, moves).
  ['src/canonical-mutations.js', 'film', 'INSERT INTO', 1, coveredBy('tests/film-search-index-unit.mjs')],
  ['src/canonical-mutations.js', 'film_alias', 'INSERT INTO', 3, coveredBy('tests/film-search-index-merge-writer.mjs')],
  ['src/canonical-mutations.js', 'film_alias', 'DELETE FROM', 1, coveredBy('tests/film-search-index-merge-writer.mjs')],
  ['src/canonical-mutations.js', 'film', 'DELETE FROM', 1, coveredBy('tests/film-search-index-merge-writer.mjs')],
  ['src/canonical-mutations.js', 'film_redirect', 'INSERT INTO', 1, coveredBy('tests/film-search-index-merge-writer.mjs')],
  ['src/canonical-mutations.js', 'film_redirect', 'UPDATE', 1, coveredBy('tests/film-search-index-merge-writer.mjs')],
  ['src/canonical-mutations.js', 'film_localization_source', 'INSERT INTO', 1, coveredBy('tests/film-search-index-merge-writer.mjs')],
  ['src/canonical-mutations.js', 'film_localization_source', 'DELETE FROM', 1, coveredBy('tests/film-search-index-merge-writer.mjs')],
  ['src/canonical-mutations.js', 'film_dimension', 'DELETE FROM', 3, coveredBy('tests/film-search-index-merge-writer.mjs')],
  ['src/canonical-mutations.js', 'film_dimension', 'UPDATE', 1, coveredBy('tests/film-search-index-merge-writer.mjs')],
  // src/film-admission.js: three Film inserts and the Letterboxd short-code alias.
  ['src/film-admission.js', 'film', 'INSERT INTO', 3, coveredBy('tests/film-search-index-admission-writers.mjs')],
  ['src/film-admission.js', 'film_alias', 'INSERT INTO', 2, coveredBy('tests/film-search-index-admission-writers.mjs')],
  // src/film-admission-unified.js (AIR-807, ADR 0241 S2, dormant): the one admission commit that mints or reuses a Film and adds the short-code alias; the parallel interface AIR-775 names.
 ['src/film-admission-unified.js', 'film', 'INSERT INTO', 1, coveredBy('tests/film-search-index-admission-writers.mjs')],
 ['src/film-admission-unified.js', 'film', 'UPDATE', 1, coveredBy('tests/film-admission-tmdb-first.mjs')],
 ['src/film-admission-unified.js', 'film_alias', 'INSERT INTO', 1, coveredBy('tests/film-search-index-admission-writers.mjs')],
  // Owner title authority: whole-set replace of owner_review_entry.
  ['src/owner-review-d1.js', 'owner_review_entry', 'DELETE FROM', 1, coveredBy('tests/film-search-index-owner-writer.mjs')],
  ['src/owner-review-d1.js', 'owner_review_entry', 'INSERT INTO', 1, coveredBy('tests/film-search-index-owner-writer.mjs')],
  // Exemptions with a reason.
  ['src/film-localization-reconciler.js', 'film_dimension', 'DELETE FROM', 1, exempt('writes the localization PROJECTION row back to its pre-image or to the resolver output; the authoritative title (owner evidence, sources) is unchanged, and the index is derived from the authority, not from the projection. The index-only repair outcome of this reconciler is S3b')],
  ['src/film-localization-reconciler.js', 'film_dimension', 'UPDATE', 1, exempt('same: projection row only; see S3b')],
  ['src/film-dimension-retirement.js', 'film_dimension', 'DELETE FROM', 1, exempt('retires only fingerprint, prediction and unlocked metadata copy rows (RETIRABLE_DIMENSIONS); never identity or localization, so no name or title input changes')],
  ['src/film-dimension-retirement.js', 'film_dimension', 'INSERT INTO', 1, exempt('restores the pre-image of exactly those retired rows (recovery); the same three dimensions, no name or title input')],
  ['src/catalog-enrichment-dead-tmdb.js', 'film_dimension', 'UPDATE', 1, exempt('ADR 0302: rewrites only the tmdbId noted in the identity dimension provenance, in the batch of the fenced Film writer; no name or title input changes')],
  ['src/letterboxd-lid-attach.js', 'film', 'UPDATE', 1, exempt('sets canonical_identity only (WHERE it is NULL); original_title, aliases and every title input are untouched')],
  ['src/film-discovery-order.js', 'film', 'UPDATE', 3, exempt('writes only the discovery-order columns and their provenance. original_title, aliases and every title input are untouched, so the derived search index does not change')],
  ['src/film-search-index-unit.js', 'film_alias', 'INSERT INTO', 1, coveredBy('tests/film-title-any-film.mjs')],
  ['src/film-search-index-unit.js', 'film_alias', 'DELETE FROM', 1, coveredBy('tests/film-title-any-film.mjs')],
  ['src/film-search-index-writer.js', 'film_alias', 'INSERT INTO', 1, exempt('the seam only RETURNS the merged-name alias statement (mergedNameStatements) for the two merge writers to put in their own fenced batch; it executes nothing itself')],
  // Offline tooling.
  ['scripts/bench-watchlist-retention.mjs', 'film', 'INSERT INTO', 1, SCRIPT],
  ['scripts/air-1023-admin-live-workerd.mjs', 'film', 'INSERT INTO', 1, SCRIPT],
  ['scripts/air-1023-admin-live-workerd.mjs', 'film_dimension', 'INSERT INTO', 1, SCRIPT],
  ['scripts/air-1024-admin-live-routes-workerd.mjs', 'film', 'INSERT INTO', 1, SCRIPT],
  ['scripts/air-1024-admin-live-routes-workerd.mjs', 'film_alias', 'INSERT INTO', 1, SCRIPT],
  ['scripts/air-1024-admin-live-routes-workerd.mjs', 'film_dimension', 'INSERT INTO', 1, SCRIPT],
  ['scripts/air-1025-admin-live-person-workerd.mjs', 'film', 'INSERT INTO', 1, SCRIPT],
  ['scripts/air-1025-admin-live-person-workerd.mjs', 'film_alias', 'INSERT INTO', 1, SCRIPT],
  ['scripts/air-1025-admin-live-person-workerd.mjs', 'film_dimension', 'INSERT INTO', 1, SCRIPT],
  ['scripts/air-1026-admin-all-catalogue-workerd.mjs', 'film', 'INSERT INTO', 1, SCRIPT],
  ['scripts/air-1026-admin-all-catalogue-workerd.mjs', 'film_alias', 'INSERT INTO', 1, SCRIPT],
  ['scripts/air-1026-admin-all-catalogue-workerd.mjs', 'film_dimension', 'INSERT INTO', 1, SCRIPT],
  ['scripts/air-1027-review-workerd.mjs', 'film', 'INSERT INTO', 1, SCRIPT],
  ['scripts/air-1027-review-workerd.mjs', 'film_alias', 'INSERT INTO', 2, SCRIPT],
  ['scripts/air-1027-review-workerd.mjs', 'film_dimension', 'INSERT INTO', 1, SCRIPT],
  ['scripts/air-1028-health-workerd.mjs', 'film_alias', 'INSERT INTO', 1, SCRIPT],
  ['scripts/air-1028-health-workerd.mjs', 'film_dimension', 'INSERT INTO', 1, SCRIPT],
  ['scripts/air-1028-health-workerd.mjs', 'film', 'INSERT INTO', 1, SCRIPT],
  ['scripts/air-1030-limbo-workerd.mjs', 'film_alias', 'INSERT INTO', 1, SCRIPT],
  ['scripts/air-1030-limbo-workerd.mjs', 'film_dimension', 'INSERT INTO', 1, SCRIPT],
  ['scripts/air-1030-limbo-workerd.mjs', 'film', 'INSERT INTO', 1, SCRIPT],
  ['scripts/prediction-view-scoped-measure.mjs', 'film', 'INSERT INTO', 1, SCRIPT],
  ['scripts/canonical-person-v1-scale-measure.mjs', 'film', 'INSERT INTO', 1, SCRIPT],
  ['scripts/catalog-enrichment-harness.mjs', 'film', 'INSERT INTO', 3, SCRIPT],
  ['scripts/epg-producer-m2b-synthetic.mjs', 'film', 'INSERT INTO', 1, SCRIPT],
  ['scripts/film-search-parity-profile.mjs', 'film', 'INSERT INTO', 1, SCRIPT],
  ['scripts/film-search-parity-profile.mjs', 'film_alias', 'INSERT INTO', 1, SCRIPT],
  ['scripts/film-search-parity-profile.mjs', 'film_dimension', 'INSERT INTO', 1, SCRIPT],
  ['scripts/film-search-parity-profile.mjs', 'film_localization_source', 'INSERT INTO', 1, SCRIPT],
  ['scripts/film-search-parity-profile.mjs', 'film_redirect', 'INSERT INTO', 1, SCRIPT],
  ['scripts/film-search-parity-profile.mjs', 'owner_review_entry', 'INSERT INTO', 1, SCRIPT],
  // AIR-899 R2 operator: offline lifecycle seed/load string sites + read-only refusal literals; never a production writer.
  ['scripts/film-search-r2-harness.mjs', 'film', 'DELETE FROM', 2, SCRIPT],
  ['scripts/film-search-r2-harness.mjs', 'film', 'INSERT INTO', 1, SCRIPT],
  ['scripts/film-search-r2-harness.mjs', 'film_dimension', 'INSERT INTO', 1, SCRIPT],
  ['scripts/film-search-r2-harness.mjs', 'film_localization_source', 'INSERT INTO', 1, SCRIPT],
  ['scripts/film-search-r2-harness.mjs', 'owner_review_entry', 'INSERT INTO', 2, SCRIPT],
  ['scripts/epg-producer-m2b-synthetic.mjs', 'film_dimension', 'INSERT INTO', 1, SCRIPT],
  ['scripts/epg-producer-m2b-synthetic.mjs', 'film_localization_source', 'INSERT INTO', 1, SCRIPT],
  ['scripts/epg-producer-m2b-synthetic.mjs', 'film_redirect', 'INSERT INTO', 1, SCRIPT],
  ['scripts/footer-memory-profile.mjs', 'film', 'INSERT INTO', 1, SCRIPT],
  ['scripts/footer-memory-profile.mjs', 'film_dimension', 'INSERT INTO', 1, SCRIPT],
  ['scripts/local-d1.mjs', 'film', 'INSERT INTO', 2, SCRIPT],
  ['scripts/notification-pass-workerd.mjs', 'film', 'INSERT INTO', 1, SCRIPT],
  ['scripts/air-1035-recent-backfill.mjs', 'film', 'UPDATE', 1, exempt('the AIR-1035 one-off backfill writes film.personal_updated_at only, a display-order timestamp that is no name and no search term')],
  ['src/personal-updated.js', 'film', 'UPDATE', 2, exempt('writes film.personal_updated_at only, a display-order timestamp that is no name and no search term')],
  ['scripts/local-d1.mjs', 'film_dimension', 'INSERT INTO', 2, SCRIPT],
];
// Statements whose table is a template placeholder (a Film or Person shared helper). Each names the placeholder, the verb and the Film table it reaches.
const DYNAMIC_INVENTORY = [
  ['src/localization-sources.js', 'spec.table', 'INSERT INTO', 1, coveredBy('tests/film-search-index-localization-writers.mjs')],
  // Offline synthetic measurement (AIR-763): the helper inserts bulk synthetic rows into a scratch sqlite copy of the schema; the tables it reaches are film (plus person, canonical_revision, person_external_id, person_alias and film_person_credit). Never a runtime writer.
  ['scripts/canonical-person-v1-scale-measure.mjs', 'table', 'INSERT INTO', 1, SCRIPT],
  // AIR-854 offline cost measurement: the helper fills a disposable sqlite copy of the schema; the Film tables it reaches are film and film_redirect (plus film_external_id and the published_epg tables). Never a runtime writer.
  ['scripts/air-854-availability-providers-workerd.mjs', 'table', 'INSERT INTO', 1, SCRIPT],
  // AIR-855 offline cost measurement: the helper fills a disposable local D1 with the schema; the Film tables it reaches are film, film_external_id and film_redirect (plus canonical_revision and the published_epg tables). Never a runtime writer.
  ['scripts/air-855-enrichment-availability-workerd.mjs', 'into', 'INSERT INTO', 1, SCRIPT],
  ['scripts/air-857-admin-availability-workerd.mjs', 'table', 'INSERT INTO', 1, SCRIPT],
  // AIR-891 offline cost measurement: the helper fills a disposable local D1; the Film tables it reaches are film, film_alias, film_dimension and film_redirect. Never a runtime writer.
  ['scripts/air-891-selection-scale.mjs', 'table', 'INSERT INTO', 1, SCRIPT],
  // AIR-899 R2 offline shadow load helper: INSERT INTO ${tableName} / UPDATE ${name} for export closure tables only (never production).
  ['scripts/film-search-r2-harness.mjs', 'tableName', 'INSERT INTO', 1, SCRIPT],
  ['scripts/film-search-r2-harness.mjs', 'name', 'UPDATE', 1, SCRIPT],
];

// Indirect sites (AIR-808 S3.2c review): statements built from a SHARED SQL definition (src/canonical-film-writers.js LOCALIZATION_ROW, PROJECTION_UPSERT) and pushed by a file that holds no table-name literal.
// The text scan above cannot see them, so each pushing site is listed with its shared definition, its count and the per-path test, and its file must call the fenced unit planner. A definition is
// not a site: the definitions live in a covered file above (canonical-film-writers.js); only the pushes count here. A new push of a shared definition anywhere under src/ fails until it is listed.
const INDIRECT_PUSH = /\.push\(\[\s*(ROW\.legacySourceInsert|ROW\.sourceUpsert|PROJECTION_UPSERT|LOCALIZATION_ROW\.(?:legacySourceInsert|sourceUpsert|upsert))\b/g;
const WRITER_TEST = 'tests/film-search-index-localization-writers.mjs';
const RECONCILER = exempt('the reconciler restores the localization PROJECTION row to the resolver output over the SAME inputs and, for a lossless legacy candidate, preserves the existing automatic dimension value as a source row the resolver already counted; the effective title is the resolver output, not a new input, and the index is derived from the authority. The index-only repair outcome of this reconciler is S3b');
const INDIRECT_INVENTORY = [
  ['src/film-localization-projection.js', 'ROW.legacySourceInsert', 1, coveredBy(WRITER_TEST)],
  ['src/film-localization-projection.js', 'ROW.sourceUpsert', 1, coveredBy(WRITER_TEST)],
  ['src/film-localization-projection.js', 'PROJECTION_UPSERT', 1, coveredBy(WRITER_TEST)],
  ['src/film-localization-reconciler.js', 'ROW.legacySourceInsert', 1, RECONCILER],
  ['src/film-localization-reconciler.js', 'PROJECTION_UPSERT', 1, RECONCILER],
];

const files = [];
for (const dir of ['src', 'scripts']) {
  const walk = path => fs.readdirSync(path, {withFileTypes: true}).forEach(entry => {
    const file = path + '/' + entry.name;
    if (entry.isDirectory()) return walk(file);
    if (/\.m?js$/.test(entry.name)) files.push(file);
  });
  walk(dir);
}
const found = new Map();
const foundDynamic = new Map();
for (const file of files) {
  const text = fs.readFileSync(file, 'utf8');
  for (const m of text.matchAll(WRITE)) { const key = [file, m[2].toLowerCase(), verbOf(m[1])].join('|'); found.set(key, (found.get(key) || 0) + 1); }
  for (const m of text.matchAll(DYNAMIC)) { const key = [file, m[2], verbOf(m[1])].join('|'); foundDynamic.set(key, (foundDynamic.get(key) || 0) + 1); }
}
// Indirect pushes: found == listed, each file calls the planner, each test file exists and names the path.
const indirectFound = new Map();
for (const file of files.filter(f => f.startsWith('src/'))) for (const m of fs.readFileSync(file, 'utf8').matchAll(INDIRECT_PUSH)) { const key = file + '|' + m[1]; indirectFound.set(key, (indirectFound.get(key) || 0) + 1); }
assert.deepEqual([...indirectFound].sort(), INDIRECT_INVENTORY.map(([file, symbol, count]) => [file + '|' + symbol, count]).sort(), 'every push of a shared localization statement definition is on the indirect inventory with its exact count');
for (const [file, symbol, , disposition] of INDIRECT_INVENTORY) {
  const text = fs.readFileSync(file, 'utf8');
  if (disposition.disposition === 'exempt') { assert.ok(disposition.reason.length > 30, file + ' ' + symbol + ': an exemption needs its reason'); continue; }
  assert.equal(disposition.disposition, 'covered', file + ' ' + symbol + ': covered or exempt');
  assert.match(text, /planFilmSearchIndexUnit\(/, file + ' ' + symbol + ': an indirect writer calls the fenced unit planner');
  assert.match(text, /fenced\.commit\([^)]*index\s*\?\s*index\.statements\s*:\s*\[\]\)/, file + ' ' + symbol + ': the unit is handed to the fenced commit (same batch, before the bump)');
  assert.ok(fs.existsSync(disposition.test) && fs.readFileSync(disposition.test, 'utf8').includes('writeFilmLocalizationProjection'), symbol + ': the named test exercises the writer');
}
const listed = new Map(INVENTORY.map(([file, table, verb, count]) => [[file, table, verb].join('|'), count]));
assert.equal(listed.size, INVENTORY.length, 'no duplicate inventory entry');
const show = map => JSON.stringify([...map].sort());
assert.deepEqual([...found].sort(), [...listed].sort(), 'every write of film, film_alias, film_redirect, film_dimension, film_localization_source or owner_review_entry is on the inventory with its exact count (a new or removed site fails here; add it with a disposition)\nfound: ' + show(found) + '\nlisted: ' + show(listed));
// Dynamic placeholders: only the listed ones may exist among those that write a table the index depends on. Other helpers (Person, receipts) are not Film writers: they are matched here
// and must be explained, so a new Film-capable placeholder cannot slip in.
const dynamicListed = new Map(DYNAMIC_INVENTORY.map(([file, expr, verb, count]) => [[file, expr, verb].join('|'), count]));
const KNOWN_NON_FILM = new Set();
for (const [key, count] of foundDynamic) assert.ok(dynamicListed.get(key) === count || KNOWN_NON_FILM.has(key), 'unlisted template-table write: ' + key + ' (state which table it reaches and give it a disposition)');
for (const [key, count] of dynamicListed) assert.equal(foundDynamic.get(key), count, 'listed template-table write disappeared or changed: ' + key);

// Dispositions are complete and justified.
const ALL = [...INVENTORY, ...DYNAMIC_INVENTORY];
for (const [file, table, verb, , disposition] of ALL) {
  const label = [file, table, verb].join(' ');
  assert.ok(['covered', 'exempt', 'pending'].includes(disposition.disposition), label + ': a disposition');
  if (disposition.disposition === 'exempt') assert.ok(typeof disposition.reason === 'string' && disposition.reason.length > 30, label + ': an exemption needs its reason');
  if (disposition.disposition === 'pending') assert.ok(typeof disposition.slice === 'string' && /^S3\.\d/.test(disposition.slice), label + ': a pending site names its slice');
  if (disposition.disposition === 'covered') {
    const text = fs.readFileSync(file, 'utf8');
    assert.match(text, /film-search-index-writer|FilmSearchIndexWriter|film-search-index-unit|FilmSearchIndexUnit/, label + ': a covered file uses the seam or the fenced unit planner');
    assert.ok(fs.existsSync(disposition.test || ''), label + ': a covered site names the test file of its per-path fence');
    // Importing is not participation: the file must CALL a planner of the seam. Each slice that closes a site adds its own per-path fence assertion (same batch, same fence) in its test.
    assert.match(text, /(planFilmIndexUnit|planFilmIndexRemoval|mergedNameStatements|planFilmSearchIndexUnit|planFilmSearchMergeUnit|planOwnerIndexUnits)\(/, label + ': a covered file calls a seam planner, not only imports it');
  }
}
// Exemptions never hide a runtime writer of a name or title input: scripts are the only offline exemptions and src exemptions are the named ones above.
assert.deepEqual(ALL.filter(entry => entry[4].disposition === 'exempt' && entry[0].startsWith('src/')).map(entry => entry[0] + ' ' + entry[1]).sort(), [
  'src/catalog-enrichment-dead-tmdb.js film_dimension', 'src/film-dimension-retirement.js film_dimension', 'src/film-dimension-retirement.js film_dimension', 'src/film-discovery-order.js film', 'src/film-localization-reconciler.js film_dimension', 'src/film-localization-reconciler.js film_dimension', 'src/film-search-index-writer.js film_alias', 'src/letterboxd-lid-attach.js film', 'src/personal-updated.js film',
]);
// AIR-875: the frozen legacy repository and the offline import tools are deleted. Permanent detection: the file must stay gone and no source or script may construct or name it, so a runtime writer of the index inputs cannot reappear silently.
{
  assert.equal(fs.existsSync('src/canonical-repository.js'), false, 'the legacy repository file is deleted (AIR-875)');
  assert.deepEqual(files.filter(f => /createCanonicalRepository/.test(fs.readFileSync(f, 'utf8'))), [], 'no file under src/ or scripts/ constructs the legacy repository');
  assert.deepEqual(files.filter(f => /canonical-repository\.js/.test(fs.readFileSync(f, 'utf8'))), [], 'no file under src/ or scripts/ names the legacy repository');
}
// The seam itself writes the index tables only, and nothing else under src/ does (S3 slices call the seam; no other file may write the derived tables).
for (const file of files.filter(f => f.startsWith('src/') && f !== 'src/film-search-index-writer.js' && f !== 'src/domain/film-search-index.js')) {
  assert.equal(/(INSERT\s+INTO|DELETE\s+FROM|UPDATE)\s+film_search_(term|sort)/i.test(fs.readFileSync(file, 'utf8')), false, file + ' writes a derived index table outside the builder');
}
// Closure state: the inventory is closed only when no site is pending. The card (AIR-808) is not Done while this is false.
const open = ALL.filter(entry => entry[4].disposition === 'pending');
const closed = open.length === 0;
const covered = ALL.filter(entry => entry[4].disposition === 'covered').length;
// Two different numbers, reported apart: ENTRIES (one per file, table and verb) and SQL SITES (the statements each entry counts).
const sitesOf = list => list.reduce((sum, entry) => sum + entry[3], 0);
const bySlice = {};
for (const entry of open) bySlice[entry[4].slice] = (bySlice[entry[4].slice] || 0) + entry[3];
console.log('film-search-writer-inventory: ' + ALL.length + ' entries / ' + sitesOf(ALL) + ' SQL sites; covered ' + covered + ' entries / ' + sitesOf(ALL.filter(entry => entry[4].disposition === 'covered')) + ' sites, exempt ' + (ALL.length - covered - open.length) + ' entries / '
  + sitesOf(ALL.filter(entry => entry[4].disposition === 'exempt')) + ' sites, pending ' + open.length + ' entries / ' + sitesOf(open) + ' sites ' + JSON.stringify(bySlice) + '; indirect (shared definition) sites ' + sitesOf(INDIRECT_INVENTORY.map(entry => [0, 0, 0, entry[2]])) + ' (covered ' + INDIRECT_INVENTORY.filter(entry => entry[3].disposition === 'covered').length + ', exempt ' + INDIRECT_INVENTORY.filter(entry => entry[3].disposition === 'exempt').length + ') in ' + new Set(INDIRECT_INVENTORY.map(entry => entry[0])).size + ' files, reported apart from the literal sites above; inventory closed: ' + closed);
console.log('film-search-writer-inventory: ok');
