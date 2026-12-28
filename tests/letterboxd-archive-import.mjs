// AIR-1076 (ADR 0292 sections 2, 4, 5): the engine of the one-press archive import, run as the BUILT Worker bundle holds it, on synthetic archives.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {workerBundle} from './worker-bundle.mjs';
import {zipArchive} from './fixtures/letterboxd-archive.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'iptv-archive-import-'));
process.on('exit', () => {try {fs.rmSync(root, {recursive: true, force: true});} catch {/* best effort */}});
const bundle = workerBundle();
let text = fs.readFileSync(bundle.index, 'utf8');
const mutation = process.env.LETTERBOXD_ARCHIVE_IMPORT_MUTATION;
if (mutation) {
  const [from, to] = JSON.parse(mutation);
  assert.equal(text.split(from).length, 2, 'the mutation text must occur exactly once in the bundle');
  text = text.replace(from, () => to);
}
fs.copyFileSync(bundle.workflow, path.join(root, 'workflow-entry.js'));
fs.writeFileSync(path.join(root, 'index.js'), text + '\nexport {LetterboxdArchiveImport, PersonalFacts, LetterboxdDiary};\n');
const {LetterboxdArchiveImport: engine, PersonalFacts, LetterboxdDiary} = await import(pathToFileURL(path.join(root, 'index.js')).href);

// ---- the names the engine and the retained writers take out of PersonalFacts ----
for (const name of ['applyObservation', 'compareObservations', 'observe', 'validValue']) assert.equal(typeof PersonalFacts[name], 'function', name);

const NAME = 'letterboxd-demo-user-2026-12-20-10-30-utc.zip', AT = '2026-12-20T10:30:00.000Z';
const uri = code => 'https://boxd.it/' + code;
const table = (header, rows) => [header, ...rows.map(row => row.join(','))].join('\n') + '\n';
const WATCHED = 'Date,Name,Year,Letterboxd URI', RATINGS = WATCHED + ',Rating', DIARY = RATINGS + ',Rewatch,Tags,Watched Date';
const seen = (code, name = 'Film ' + code, year = 2000) => ['2026-01-05', name, year, uri(code)];
const rated = (code, rating, name, year) => [...seen(code, name, year), rating];
let entry = 0;
const diary = (date, {name = 'Film a', year = 2000, rating = '', rewatch = '', link} = {}) => ['2026-01-06', name, year, uri(link ?? 'd' + (++entry)), rating, rewatch, '', date];
function zip({watched = [seen('a')], ratings = [rated('a', 4)], viewings = [], files = {}} = {}) {
  const all = {'watched.csv': table(WATCHED, watched), 'ratings.csv': table(RATINGS, ratings), 'diary.csv': table(DIARY, viewings), ...files};
  return new Uint8Array(zipArchive(Object.entries(all).filter(([, data]) => data !== null).map(([name, data]) => ({name, data}))));
}
const read = (options, more = {}) => engine.readImportArchive({fileName: NAME, bytes: zip(options), ...more});
const refusal = async (code, options, more) => {
  const answer = await read(options, more);
  assert.equal(answer.status, 'refused', code);
  assert.equal(answer.code, code);
  assert.equal(answer.films, undefined, 'a refusal carries nothing to write');
  return answer.detail;
};

// ---- the export time comes from the file name ----
assert.equal(engine.importExportTime(NAME), AT);
assert.equal(engine.importExportTime(NAME.replace('.zip', ' (1).zip')), AT, 'a browser copy suffix');
for (const fileName of ['export.zip', NAME.replace('.zip', '-copy.zip'), NAME.replace('.zip', ' copy.zip'), '']) await refusal('export_time_missing', {}, {fileName});

// ---- refusals ----
await refusal('import_running', {}, {activeJob: true});
await refusal('archive_older', {}, {lastImportedAt: '2026-12-20T10:31:00.000Z'});
assert.equal((await read({}, {lastImportedAt: AT})).status, 'accepted', 'the same archive again');
assert.equal((await read({}, {lastImportedAt: '2026-11-08T13:55:00.000Z'})).status, 'accepted');
await refusal('last_import_unreadable', {}, {lastImportedAt: 'soon'});
for (const file of ['watched.csv', 'ratings.csv', 'diary.csv']) {
  assert.deepEqual(await refusal('file_missing', {files: {[file]: null}}), {file});
  assert.equal((await refusal('archive_unreadable', {files: {[file]: 'Date,Name\n'}})).reason, 'malformed_csv', file + ' lacks columns');
  assert.equal((await refusal('archive_unreadable', {files: {[file]: WATCHED + ',Rating,Watched Date\n"open\n'}})).reason, 'malformed_csv', file);
}
assert.equal((await refusal('archive_unreadable', {}, {bytes: new Uint8Array(40)})).reason, 'not_zip');
// A ratings.csv with a header and no rows is refused while ratings are stored, and also when the caller does not say.
for (const more of [{ratingsStored: true}, {}]) assert.deepEqual(await refusal('ratings_empty', {ratings: []}, more), {file: 'ratings.csv'});
assert.equal((await read({ratings: []}, {ratingsStored: false})).status, 'accepted', 'nothing stored to lose');
assert.equal((await read({}, {ratingsStored: true})).status, 'accepted', 'a ratings.csv with rows');
// Any bad or contradictory row of ratings.csv refuses the whole archive.
for (const ratings of [[rated('a', 4), rated('b', 7)], [rated('a', '')], [rated('a', 4), ['x']], [rated('a', 4), rated('a', 3)], [rated('a', 4), rated('a', 4, 'Other')]]) await refusal('ratings_invalid', {ratings});
assert.equal((await read({ratings: [rated('a', 4), rated('a', 4)]})).status, 'accepted', 'an identical repeated row');
assert.equal((await read({files: {'watchlist.csv': 'nonsense'}})).status, 'accepted', 'watchlist.csv is not imported');

// A bad watched or diary row is skipped and listed; a contradicted watched code is withheld.
{
  const archive = await read({watched: [seen('a'), seen('b'), seen('b', 'Renamed'), ['2026-13-01', 'X', 2000, uri('x')]], viewings: [diary('2026-02-30')]});
  assert.equal(archive.status, 'accepted');
  assert.deepEqual(archive.films.map(film => film.code), ['a']);
  assert.deepEqual(archive.skipped.map(row => [row.file, row.reason]), [['watched.csv', 'invalid_date'], ['diary.csv', 'invalid_date'], ['watched.csv', 'conflict']]);
}

// ---- merge rules ----
const obs = (filmId, kind, value, observedAt, source = 'letterboxd_export') => PersonalFacts.observe({factKey: filmId, fact: kind, value, observedAt, source});
const OLD = '2026-11-01T00:00:00.000Z', NEW = '2026-12-22T00:00:00.000Z';
const plan = async (options, input = {}) => engine.planImport({archive: await read(options), identities: {a: 'film:a', b: 'film:b'}, ...input});
const ratingsOf = answer => answer.changes.filter(item => item.kind === 'rating').map(item => [item.filmId, item.observation.value]);
const stored = async (rating, at, source) => ({'film:a': {rating: await obs('film:a', 'rating', rating, at, source), watched: await obs('film:a', 'watched', true, at, source)}});

// A new rating, the newer value wins, and a repeated import adds nothing.
{
  const first = await plan({});
  assert.deepEqual(ratingsOf(first), [['film:a', 4]]);
  assert.deepEqual(first.counts, {ratingsAdded: 1, ratingsChanged: 0, ratingsRemoved: 0, watchedMarked: 1, viewingsAdded: 0, newFilms: 0});
  assert.equal(first.changes.find(item => item.kind === 'rating').history.kind, 'first_observed');
  assert.equal(first.changes[0].observation.observedAt, AT);
  const facts = {'film:a': Object.fromEntries(first.changes.map(item => [item.kind, item.observation]))};
  const again = await plan({}, {facts});
  assert.deepEqual([again.changes, again.confirmations], [[], []]);
}
{
  const changed = await plan({}, {facts: await stored(2, OLD, 'owner')});
  assert.deepEqual(ratingsOf(changed), [['film:a', 4]]);
  assert.equal(changed.counts.ratingsChanged, 1);
  assert.equal(changed.changes.find(item => item.kind === 'rating')?.history.previous.value, 2);
  assert.deepEqual(ratingsOf(await plan({}, {facts: await stored(2, NEW, 'owner')})), [], 'a newer stored value wins');
  const equal = await plan({}, {facts: await stored(4, OLD)});
  assert.deepEqual(equal.changes, [], 'an equal value adds no history');
  assert.deepEqual(equal.confirmations.map(item => [item.kind, item.observation.observedAt]), [['watched', AT], ['rating', AT]]);
  const floorOnly = await plan({}, {facts: {'film:a': {ratingFloor: await obs('film:a', 'rating', 1, NEW, 'letterboxd_films_list')}}});
  assert.deepEqual(ratingsOf(floorOnly), [], 'a newer scan floor wins');
}

// A removal: identified, watched, no rating row in an intact ratings.csv, and an older stored rating.
const unrated = {watched: [seen('a')], ratings: [rated('k', 2)]};
{
  const removed = await plan(unrated, {facts: await stored(3.5, OLD, 'owner')});
  assert.deepEqual(ratingsOf(removed), [['film:a', null]]);
  assert.equal(removed.counts.ratingsRemoved, 1);
  assert.equal(removed.changes[0].history.previous.value, 3.5, 'the history keeps the previous value');
  assert.deepEqual(ratingsOf(await plan(unrated, {facts: await stored(3.5, NEW)})), [], 'a newer rating stays');
  assert.deepEqual(ratingsOf(await plan(unrated, {facts: await stored(3.5, AT, 'owner')})), [], 'a rating of the same instant stays');
  // The same instant from a source of equal rank: the comparator alone could let the empty value win on the observation id.
  let tied;
  for (let n = 0; !tied; n++) {
    const rating = await PersonalFacts.observe({factKey: 'film:a', fact: 'rating', value: 3.5, observedAt: AT, source: 'letterboxd_diary', sourceRef: 'v' + n});
    const empty = await PersonalFacts.observe({factKey: 'film:a', fact: 'rating', value: null, observedAt: AT, source: 'letterboxd_export', sourceRef: (await read(unrated)).sha256});
    if (PersonalFacts.compareObservations(empty, rating) > 0) tied = rating;
  }
  assert.deepEqual(ratingsOf(await plan(unrated, {facts: {'film:a': {rating: tied}}})), []);
  assert.deepEqual(ratingsOf(await plan(unrated)), [], 'no stored rating gets no empty rating');
  assert.deepEqual(ratingsOf(await plan(unrated, {facts: await stored(null, OLD)})), []);
  const floor = await plan(unrated, {facts: {'film:a': {ratingFloor: await obs('film:a', 'rating', 5, OLD, 'letterboxd_films_list')}}});
  assert.deepEqual(ratingsOf(floor), [['film:a', null]], 'a rating known only from a scan floor is stored');
}
// The merge rules never touch a Film absent from the archive; its marks are removed by the job's last step (AIR-1224, tests/letterboxd-archive-job.mjs).
{
  const facts = {...await stored(3, OLD), 'film:b': {rating: await obs('film:b', 'rating', 5, OLD)}};
  const answer = await plan({watched: [seen('a')], ratings: [rated('a', 3)]}, {facts});
  assert.equal([...answer.changes, ...answer.confirmations].some(item => item.filmId === 'film:b'), false);
  // Nor is a rating cleared for a Film whose watched row was skipped.
  const skipped = await plan({watched: [['bad', 'Film a', 2000, uri('a')]], ratings: [rated('k', 2)]}, {facts: await stored(3, OLD)});
  assert.deepEqual(skipped.changes, []);
}
// A damaged ratings.csv removes no rating: there is no archive to plan from.
{
  for (const files of [{'ratings.csv': null}, {'ratings.csv': ''}, {'ratings.csv': 'Date,Name\n'}, {'ratings.csv': table(RATINGS, [rated('b', 9)])}]) {
    const archive = await read({watched: [seen('a')], files});
    assert.equal(archive.status, 'refused');
    await assert.rejects(engine.planImport({archive, identities: {a: 'film:a'}, facts: await stored(3, OLD)}), /not accepted/);
  }
}
// Two codes of one Film: one rating row keeps it from being a removal; disagreeing rows write no rating.
{
  const identities = {a: 'film:a', b: 'film:a'}, facts = await stored(2, OLD);
  assert.deepEqual(ratingsOf(await plan({watched: [seen('a'), seen('b')], ratings: [rated('b', 5)]}, {identities, facts})), [['film:a', 5]]);
  const split = await plan({watched: [seen('a'), seen('b')], ratings: [rated('a', 1), rated('b', 5)]}, {identities, facts});
  assert.deepEqual(ratingsOf(split), []);
  assert.deepEqual(split.conflicts, [{filmId: 'film:a', codes: ['a', 'b'], reason: 'ratings_disagree'}]);
}
// A Film without an identity is left for admission, with its viewings.
{
  const answer = await plan({watched: [seen('a'), seen('z')], viewings: [diary('2026-03-01', {name: 'Film z'})]}, {identities: {a: 'film:a'}});
  assert.equal(answer.counts.newFilms, 1);
  assert.deepEqual([answer.unidentified[0].code, answer.unidentified[0].rating, answer.unidentified[0].viewings.length], ['z', null, 1]);
  assert.equal(answer.viewings.length, 0);
}

// A stored EMPTY rating older than the archive is confirmed at the export time, so that an older later observation cannot override it; a newer one is left.
{
  const identities = {a: 'film:a'}, empty = async at => ({'film:a': {rating: await PersonalFacts.observe({factKey: 'film:a', fact: 'rating', value: null, observedAt: at, source: 'letterboxd_film_page', sourceRef: null}), watched: null}});
  const only = {ratings: [rated('b', 4)], watched: [seen('a')]};
  const confirmed = await plan(only, {identities, facts: await empty(OLD)});
  const rating = confirmed.confirmations.filter(item => item.kind === 'rating');
  assert.deepEqual([rating.map(item => [item.filmId, item.observation.value, item.observation.observedAt]), confirmed.changes.filter(item => item.kind === 'rating')], [[['film:a', null, AT]], []]);
  const newer = await plan(only, {identities, facts: await empty(NEW)});
  assert.deepEqual(newer.confirmations.filter(item => item.kind === 'rating'), []);
}

// ---- viewing history ----
{
  // Joined by exact name and year within the same archive; no match or two matches are listed.
  const archive = await read({watched: [seen('a'), seen('b', 'Twin'), seen('c', 'Twin')], viewings: [diary('2026-03-01'), diary('2026-03-01', {name: 'film a'}), diary('2026-03-01', {year: 2001}), diary('2026-03-01', {name: 'Twin'}), diary('')]});
  assert.equal(archive.viewings.length, 1);
  assert.deepEqual(archive.skipped.map(row => row.reason), ['film_not_in_archive', 'film_not_in_archive', 'film_ambiguous', 'watched_date_missing']);
}
const three = {viewings: [diary('2026-03-01', {rating: 4, link: 'e1'}), diary('2026-03-01', {rating: 4, rewatch: 'Yes', link: 'e2'}), diary('2026-04-02', {rating: 5, rewatch: 'Yes', link: 'e3'}), diary('2026-04-02', {rating: 5, rewatch: 'Yes', link: 'e3'})]};
{
  const answer = await plan(three);
  assert.equal(answer.counts.viewingsAdded, 3, 'a repeated diary entry counts once');
  const [march, april] = answer.viewings.map(write => write.entry);
  assert.deepEqual([march.key, march.keyBasis, march.viewings, march.ratingAtEntry, march.rewatchRows, march.rewatchUnknownRows, march.rewatch, march.observedAt], ['day:code:a|2026-03-01', 'identity_date', 2, null, 1, 0, 'unknown', '2026-03-01T00:00:00.000Z']);
  assert.deepEqual([april.viewings, april.ratingAtEntry, april.rewatch], [1, 5, true]);
  // The second import of the same archive adds nothing.
  const again = await plan(three, {viewings: {'film:a': [march, april]}});
  assert.deepEqual(again.viewings, []);
  assert.equal(again.counts.viewingsAdded, 0);
  // A viewing never derives a rating or a watched fact.
  const none = await plan({watched: [], ratings: [rated('k', 2)], viewings: three.viewings}, {facts: await stored(3, OLD)});
  assert.deepEqual([none.changes, none.viewings], [[], []]);
}
{
  // A viewing the RSS read already stored is not added again; the day entry holds the rest.
  const rss = {key: 'viewing:1', keyBasis: 'viewing_id', viewingId: '1', watchedDate: '2026-03-01', viewings: 1};
  const [march] = (await plan(three, {viewings: {'film:a': [rss]}})).viewings;
  assert.deepEqual([march.added, march.entry.viewings, march.entry.ratingAtEntry, march.entry.rewatch], [1, 1, 4, 'unknown']);
  // More stored than the diary shows: nothing is lowered.
  assert.equal((await plan(three, {viewings: {'film:a': [{...rss, viewings: 5}]}})).viewings.some(write => write.entry.watchedDate === '2026-03-01'), false);
  // An existing day entry is raised, not duplicated.
  const day = {key: 'day:lid:x|2026-03-01', keyBasis: 'identity_date', watchedDate: '2026-03-01', viewings: 1, ratingsAtEntry: [3], rewatchRows: 0, rewatchUnknownRows: 0, rewatch: false, observedAt: OLD};
  const [raised] = (await plan(three, {viewings: {'film:a': [day]}})).viewings;
  assert.deepEqual([raised.entry.key, raised.entry.viewings, raised.added, raised.previous.viewings, raised.entry.ratingAtEntry], [day.key, 2, 1, 1, null]);
}
{
  // The changed RSS rule: the day entry loses one viewing and is removed at zero.
  const day = {keyBasis: 'identity_date', viewings: 2, rewatchRows: 1, rewatchUnknownRows: 0};
  const left = LetterboxdDiary.takeOverFromDayEntry(day, {rewatch: true});
  assert.deepEqual([left.viewings, left.rewatchRows, left.rewatch], [1, 0, false]);
  assert.equal(LetterboxdDiary.takeOverFromDayEntry(left), null);
  assert.throws(() => LetterboxdDiary.takeOverFromDayEntry({keyBasis: 'viewing_id'}), /not a day entry/);
}

console.log('letterboxd archive import: ok');
