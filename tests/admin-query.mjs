import assert from 'node:assert/strict';
import fs from 'node:fs';
import {filmQueueCounts, filmQueueMatches, personQueueCounts, personQueueMatches, queryHasText} from '../src/domain/admin-query.js';
import {scoped,scopedImports} from '../scripts/bundle-scope.mjs';

const source = fs.readFileSync('src/domain/admin-query.js', 'utf8');
const buildSource = fs.readFileSync('build.mjs', 'utf8');
// The Worker script receives the library only as the AdminQuery namespace: none of its helpers becomes a global there.
const workerBundle = buildSource.slice(buildSource.indexOf("writeAtomic('dist/server/index.js'"));
assert.match(workerBundle, /scopedImports\('src\/domain\/admin-query\.js','AdminQuery','const \{normalizeFilmSearchText:fold\}=FilmSearch;'\)/);
assert.equal(workerBundle.includes("fs.readFileSync('src/domain/admin-query.js'"), false);
const scopedSource = scoped('src/domain/film-search.js','FilmSearch')+'\n'+scopedImports('src/domain/admin-query.js','AdminQuery','const {normalizeFilmSearchText:fold}=FilmSearch;');
const namespace = new Function(`${scopedSource}\nreturn AdminQuery;`)();
assert.deepEqual(Object.keys(namespace).sort(), Object.keys(await import('../src/domain/admin-query.js')).sort(), 'the namespace lists every export of the module');
assert.match(scopedSource, /const AdminQuery=\(\(\)=>\{/);
assert.doesNotMatch(scopedSource, /^export /m);
assert.equal(fs.readFileSync('public/app.js', 'utf8').includes('admin-query'), false);
assert.doesNotMatch(source, /\bfetch\b|BUCKET|cloudflare:|node:fs|film-person-reader|R2|D1/);

const ids = rows => rows.map(row => row.id);
const queueFilms = [
  {id: 'film:reviewed', localization: {status: 'reviewed'}, identity: {status: 'resolving'}, metadata: {status: 'fresh'}, fingerprint: {status: 'current'}, prediction: {status: 'current'}, externalIds: [{value: '1', conflicting: false}], localizationConflicts: []},
  {id: 'film:localization-missing', localization: {status: 'missing'}},
  {id: 'film:localization-provisional', localization: {status: 'provisional'}},
  {id: 'film:localization-conflict', localization: {status: 'reviewed'}, localizationConflicts: [{reason: 'owner_kept', value: 'Held'}]},
  {id: 'film:identity-unresolved', identity: {status: 'unresolved'}},
  {id: 'film:identity-ambiguous', identity: {status: 'ambiguous'}},
  {id: 'film:identity-rejected', identity: {status: 'rejected'}},
  {id: 'film:metadata-missing', metadata: {status: 'missing'}},
  {id: 'film:metadata-stale', metadata: {status: 'stale'}},
  {id: 'film:metadata-failed', metadata: {status: 'failed'}},
  {id: 'film:fingerprint-not-current', fingerprint: {status: 'stale'}},
  {id: 'film:fingerprint-missing'},
  {id: 'film:prediction-not-current', prediction: {status: 'failed'}},
  {id: 'film:external-id-conflict', externalIds: [{value: '9', conflicting: true}]},
];
const filmCodes = [
  'localization-missing',
  'localization-provisional',
  'localization-conflict',
  'identity-unresolved',
  'identity-ambiguous',
  'identity-rejected',
  'metadata-missing',
  'metadata-stale',
  'metadata-failed',
  'fingerprint-not-current',
  'prediction-not-current',
  'external-id-conflict',
];
for (const code of filmCodes) {
  const rows = filmQueueMatches(queueFilms, code);
  assert.equal(rows.some(item => item.id === 'film:reviewed'), false, code);
  assert.equal(rows.some(item => item.id === `film:${code}`), true, code);
}
assert.deepEqual(ids(filmQueueMatches(queueFilms, 'identity-unresolved')), ['film:identity-unresolved'], 'resolving is in no queue');
assert.deepEqual(filmQueueMatches(queueFilms, 'nope'), []);
assert.deepEqual(filmQueueMatches(null, 'localization-missing'), []);

const queuePeople = [
  {id: 'person:ok', localization: {status: 'reviewed'}, externalIds: [{value: '1', conflicting: false}], localizationConflicts: []},
  {id: 'person:localization-missing', localization: {status: 'missing'}},
  {id: 'person:localization-provisional', localization: {status: 'provisional'}},
  {id: 'person:localization-conflict', localizationConflicts: [{reason: 'held'}]},
  {id: 'person:external-id-conflict', externalIds: [{value: '2', conflicting: true}]},
  {id: 'person:b', localization: {status: 'missing'}},
];
assert.deepEqual(ids(personQueueMatches(queuePeople, 'localization-missing')), ['person:localization-missing', 'person:b'], 'the order of the records is kept');
assert.deepEqual(personQueueMatches(queuePeople, 'identity-unresolved'), []);

// With a query: the text match inside the queue, folded, every token required; a punctuation-only query names nothing.
const named = [
  {id: 'film:yo', preferred: 'Ёжик', localization: {status: 'missing'}},
  {id: 'film:cafe', originalTitle: 'Café', localization: {status: 'missing'}},
  {id: 'film:epg', preferred: 'Quiet', epgTitle: 'needle', localization: {status: 'missing'}},
  {id: 'film:plot', preferred: 'Quiet', synopsis: 'needle', localization: {status: 'missing'}},
  {id: 'film:same', preferred: 'ежик', localization: {status: 'missing'}},
];
assert.deepEqual(ids(filmQueueMatches(named, 'localization-missing', '  ЁЖИК ')), ['film:yo', 'film:same']);
assert.deepEqual(filmQueueMatches(named, 'localization-missing', 'ежик').map(row => row.collision), [true, true]);
assert.deepEqual(ids(filmQueueMatches(named, 'localization-missing', 'cafe')), ['film:cafe']);
assert.deepEqual(ids(filmQueueMatches(named, 'localization-missing', 'needle')), ['film:epg'], 'the synopsis is not searched');
assert.equal(queryHasText('!!!'), false);
assert.deepEqual(filmQueueMatches(named, 'localization-missing', '!!!'), []);

// Queue counts: the same predicates as the live batches.
const counted = [
  {id: 'film:1', localization: {status: 'missing'}, identity: {status: 'unresolved'}, metadata: {status: 'missing'}, fingerprint: {status: 'current'}, prediction: {status: 'current'}, externalIds: []},
  {id: 'film:0', localization: {status: 'provisional'}, localizationConflicts: [{value: 'x'}], identity: {status: 'ambiguous'}, metadata: {status: 'stale'}, fingerprint: {status: 'stale'}, externalIds: [{conflicting: true}]},
  null,
  'text',
  {id: 'film:2', localization: {status: 'reviewed'}, identity: {status: 'rejected'}, metadata: {status: 'failed'}, prediction: {status: 'current'}},
];
assert.deepEqual(filmQueueCounts(counted), {
  'localization-missing': 1, 'localization-provisional': 1, 'localization-conflict': 1,
  'identity-unresolved': 1, 'identity-ambiguous': 1, 'identity-rejected': 1,
  'metadata-missing': 1, 'metadata-stale': 1, 'metadata-failed': 1,
  'fingerprint-not-current': 2, 'prediction-not-current': 1, 'external-id-conflict': 1,
});
assert.deepEqual(personQueueCounts(counted), {'localization-missing': 1, 'localization-provisional': 1, 'localization-conflict': 1, 'external-id-conflict': 1});
assert.deepEqual(filmQueueCounts([]), Object.fromEntries(Object.keys(filmQueueCounts(counted)).map(code => [code, 0])));
assert.equal(filmQueueCounts(null).error, 'invalid_records');
assert.equal(personQueueCounts('x').error, 'invalid_records');

console.log('Admin query: queue predicates, counts, folding and queue-scoped text match passed');
