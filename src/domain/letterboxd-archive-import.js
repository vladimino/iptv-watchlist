// The engine of the one-press Letterboxd archive import (AIR-1076; ADR 0292 sections 2, 4 and 5): refusals, parsing and merge
// rules. Pure: no storage, network or route. It reads what it is given and answers only the differences to write.
// Bundled into the Worker as LetterboxdArchiveImport; nothing calls it yet. Contract: docs/reference/integrations/letterboxd-export.md.
import {readExportRows, CsvError} from '../letterboxd-export.js';
import {archiveGeneratedAt, readLetterboxdArchive, ArchiveError} from './letterboxd-archive-zip.js';
import {applyObservation, compareObservations, observe} from '../personal-facts.js';

export const IMPORT_SOURCE = 'letterboxd_export';
const REQUIRED = Object.freeze([['watched', 'watched.csv'], ['ratings', 'ratings.csv'], ['diary', 'diary.csv']]);

// The export time comes from the file name only. A browser's " (1)" copy suffix is still the same export.
export const importExportTime = fileName => archiveGeneratedAt(String(fileName ?? '').replace(/ \(\d{1,3}\)(?=\.zip$)/, ''));

const refused = (code, detail = null) => ({status: 'refused', code, detail});
const listed = (file, row, reason) => ({file, record: row.record, reason, name: row.name ?? null, year: row.year ?? null});

// Every check before any write; the caller says what is stored. A refusal leaves nothing to write.
// `ratingsStored` is whether any rating is stored now. It is taken as true unless the caller says false.
export async function readImportArchive({fileName, bytes, lastImportedAt = null, activeJob = false, ratingsStored = true}) {
  if (activeJob) return refused('import_running');
  const generatedAt = importExportTime(fileName);
  if (!generatedAt) return refused('export_time_missing');
  if (lastImportedAt !== null) {
    const last = Date.parse(lastImportedAt);
    if (Number.isNaN(last)) return refused('last_import_unreadable');
    if (Date.parse(generatedAt) < last) return refused('archive_older', {generatedAt, lastImportedAt});
  }
  let zip;
  const tables = {};
  try {
    zip = await readLetterboxdArchive(bytes);
    for (const [kind, file] of REQUIRED) {
      if (!zip.files[file]) return refused('file_missing', {file});
      tables[kind] = readExportRows(kind, zip.files[file].text);
    }
  } catch (error) {
    if (error instanceof ArchiveError) return refused('archive_unreadable', {reason: error.code, file: error.file});
    if (error instanceof CsvError) return refused('archive_unreadable', {reason: 'malformed_csv', record: error.record});
    throw error;
  }

  const ratings = new Map();
  if (tables.ratings.invalidRows.length) return refused('ratings_invalid', {rows: tables.ratings.invalidRows});
  // A header with no rows would clear every stored rating of a watched Film.
  if (!tables.ratings.rows.length && ratingsStored !== false) return refused('ratings_empty', {file: 'ratings.csv'});
  for (const row of tables.ratings.rows) {
    const previous = ratings.get(row.code);
    if (previous && (previous.name !== row.name || previous.year !== row.year || previous.rating !== row.rating)) return refused('ratings_invalid', {rows: [{file: 'ratings.csv', record: row.record, reason: 'conflict'}]});
    ratings.set(row.code, row);
  }

  const skipped = tables.watched.invalidRows.concat(tables.diary.invalidRows).map(row => ({...row, name: null, year: null}));
  const watched = new Map(), conflicted = new Map();
  for (const row of tables.watched.rows) {
    const previous = watched.get(row.code);
    if (!previous) watched.set(row.code, row);
    else if (previous.name !== row.name || previous.year !== row.year) conflicted.set(row.code, previous);
  }
  for (const row of conflicted.values()) skipped.push(listed('watched.csv', row, 'conflict'));
  const kept = new Map([...watched].filter(([code]) => !conflicted.has(code)));

  const films = [...new Set([...kept.keys(), ...ratings.keys()])].sort().map(code => {
    const seen = kept.get(code), rated = ratings.get(code), first = seen ?? rated;
    return {code, uri: first.uri, name: first.name, year: first.year, watched: !!seen, watchedDate: seen?.watchedDate ?? null, rating: rated?.rating ?? null};
  });

  // A diary URI names the diary entry, not the film: a row is joined by exact name and year against this archive only.
  const titleKey = row => JSON.stringify([row.name, row.year]);
  const byTitle = new Map();
  for (const row of [...kept.values(), ...ratings.values()]) {
    const key = titleKey(row);
    if (!byTitle.has(key)) byTitle.set(key, new Set());
    byTitle.get(key).add(row.code);
  }
  const viewings = [], entries = new Set();
  for (const row of tables.diary.rows) {
    const codes = byTitle.get(titleKey(row));
    if (!row.watchedDate) skipped.push(listed('diary.csv', row, 'watched_date_missing'));
    else if (!codes) skipped.push(listed('diary.csv', row, 'film_not_in_archive'));
    else if (codes.size > 1) skipped.push(listed('diary.csv', row, 'film_ambiguous'));
    else if (!entries.has(row.uri)) {
      entries.add(row.uri);
      viewings.push({code: [...codes][0], watchedDate: row.watchedDate, rating: row.rating, rewatch: row.rewatch});
    }
  }
  return {status: 'accepted', generatedAt, sha256: zip.sha256, films, viewings, skipped};
}

// The same value of every row, or `otherwise`: with several unnamed viewings nothing is attributed to one of them.
const agreed = (values, otherwise) => values.every(value => value === values[0]) ? values[0] : otherwise;

// One film and date: the day entry holds the rows nothing stored accounts for. A count is never lowered.
function planDay({filmId, code, watchedDate, rows, stored, generatedAt}) {
  const known = stored.reduce((sum, entry) => sum + entry.viewings, 0);
  const added = rows.length - known;
  if (added <= 0) return null;
  const entry = stored.find(item => item.keyBasis === 'identity_date') ?? null;
  const marks = value => rows.filter(row => row.rewatch === value).length;
  const yes = Math.max(0, marks(true) - known), no = Math.max(0, marks(false) - known);
  const count = (entry?.viewings ?? 0) + added;
  const rating = agreed(rows.map(row => row.rating), null);
  const rewatchRows = (entry?.rewatchRows ?? 0) + yes;
  const rewatchUnknownRows = (entry?.rewatchUnknownRows ?? 0) + added - yes - no;
  const ratingsAtEntry = [...(entry?.ratingsAtEntry ?? []), ...Array(added).fill(rating)];
  const observedAt = watchedDate + 'T00:00:00.000Z';
  return {
    filmId,
    added,
    previous: entry,
    entry: {
      ...(entry ?? {key: 'day:code:' + code + '|' + watchedDate, keyBasis: 'identity_date', viewingId: null, identity: null, aliases: [], watchedDate, viewingsCertain: true, changes: [], firstObservedAt: generatedAt, observedAt, page: 1}),
      viewings: count,
      ratingAtEntry: count === 1 ? ratingsAtEntry[0] ?? null : null,
      ratingsAtEntry,
      rewatchRows,
      rewatchUnknownRows,
      rewatch: rewatchUnknownRows ? 'unknown' : rewatchRows === count ? true : rewatchRows === 0 ? false : 'unknown',
    },
  };
}

// The changed RSS rule of ADR 0292 section 5: a feed item with a new viewing id takes one viewing over from the day entry of
// its film and date. Answers the entry that remains, or null when it is removed. Not wired into the feed read.
export function takeOverFromDayEntry(entry, item = {}) {
  if (entry?.keyBasis !== 'identity_date') throw new TypeError('not a day entry');
  const viewings = entry.viewings - 1;
  if (viewings < 1) return null;
  let rewatchRows = entry.rewatchRows ?? 0, rewatchUnknownRows = entry.rewatchUnknownRows ?? 0;
  if (item.rewatch === true && rewatchRows > 0) rewatchRows--;
  else if (rewatchUnknownRows > 0) rewatchUnknownRows--;
  rewatchRows = Math.min(rewatchRows, viewings);
  rewatchUnknownRows = Math.min(rewatchUnknownRows, viewings - rewatchRows);
  return {...entry, viewings, ratingAtEntry: null, ratingsAtEntry: Array(viewings).fill(null), rewatchRows, rewatchUnknownRows, rewatch: rewatchUnknownRows ? 'unknown' : rewatchRows === viewings ? true : rewatchRows === 0 ? false : 'unknown'};
}

// The difference between an accepted archive and what is stored, computed in one pass over data the caller read in bulk.
//  identities: {code: filmId} for the films already identified.
//  facts: {filmId: {rating, watched, ratingFloor, watchedFloor}} as stored observations (PersonalFacts rowObservation).
//  viewings: {filmId: [stored viewing entries]}.
// `changes` alter what the owner sees and carry history; `confirmations` move an equal value to the export time and do not.
export async function planImport({archive, identities = {}, facts = {}, viewings = {}}) {
  if (archive?.status !== 'accepted') throw new TypeError('the archive is not accepted');
  const {generatedAt, sha256} = archive;
  const own = (map, key) => Object.hasOwn(map, key) ? map[key] : undefined;
  const byFilm = new Map(), unidentified = [];
  for (const film of archive.films) {
    const filmId = own(identities, film.code);
    if (!filmId) {
      unidentified.push({...film, viewings: archive.viewings.filter(row => row.code === film.code)});
      continue;
    }
    if (!byFilm.has(filmId)) byFilm.set(filmId, []);
    byFilm.get(filmId).push(film);
  }

  const changes = [], confirmations = [], viewingWrites = [], conflicts = [];
  const counts = {ratingsAdded: 0, ratingsChanged: 0, ratingsRemoved: 0, watchedMarked: 0, viewingsAdded: 0, newFilms: unidentified.length};
  const apply = async (filmId, kind, value, effectiveOn) => {
    const stored = own(facts, filmId)?.[kind] ?? null, floor = own(facts, filmId)?.[kind + 'Floor'] ?? null;
    const effective = !stored ? floor : !floor ? stored : compareObservations(stored, floor) >= 0 ? stored : floor;
    // A removal clears only a stored rating older than the archive. No stored rating gets no empty rating.
    if (value === null && !(effective && effective.value !== null && Date.parse(effective.observedAt) < Date.parse(generatedAt))) return;
    const observation = await observe({factKey: filmId, fact: kind, value, observedAt: generatedAt, source: IMPORT_SOURCE, sourceRef: sha256, effectiveOn});
    const record = stored ? {[kind]: stored} : {};
    if (kind === 'rating') record.ratingHistory = [];
    const {outcome} = applyObservation(record, kind, observation, {floor});
    if (outcome !== 'new' && outcome !== 'replaces') return;
    if (effective && effective.value === value) {
      confirmations.push({filmId, kind, observation});
      return;
    }
    changes.push({filmId, kind, observation, previous: effective, history: kind === 'rating' ? record.ratingHistory.at(-1) ?? null : null});
    if (kind === 'watched') counts.watchedMarked++;
    else if (value === null) counts.ratingsRemoved++;
    else if (effective && effective.value !== null) counts.ratingsChanged++;
    else counts.ratingsAdded++;
  };

  for (const [filmId, films] of byFilm) {
    const ratings = new Set(films.filter(film => film.rating !== null).map(film => film.rating));
    await apply(filmId, 'watched', true, films.find(film => film.watchedDate)?.watchedDate ?? null);
    if (ratings.size > 1) conflicts.push({filmId, codes: films.map(film => film.code), reason: 'ratings_disagree'});
    else if (ratings.size === 1) await apply(filmId, 'rating', [...ratings][0], null);
    // No rating row for this Film: every one of its codes came from watched.csv.
    else await apply(filmId, 'rating', null, null);
  }

  const days = new Map();
  for (const row of archive.viewings) {
    const filmId = own(identities, row.code);
    if (!filmId) continue;
    const key = filmId + '\0' + row.watchedDate;
    if (!days.has(key)) days.set(key, {filmId, code: row.code, watchedDate: row.watchedDate, rows: []});
    days.get(key).rows.push(row);
  }
  for (const day of days.values()) {
    const stored = (own(viewings, day.filmId) ?? []).filter(entry => entry.watchedDate === day.watchedDate);
    const write = planDay({...day, stored, generatedAt});
    if (!write) continue;
    viewingWrites.push(write);
    counts.viewingsAdded += write.added;
  }
  return {changes, confirmations, viewings: viewingWrites, unidentified, conflicts, skipped: archive.skipped, counts};
}
