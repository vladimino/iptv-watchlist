import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-982 S4: the Admin Person routes through the BUILT Worker bundle (dist/server/index.js), not the ES modules. The scoped bundle can lose a name an ES-module test still sees (a missing preamble binding is a
// ReferenceError only in the Worker), so this runs the real dispatch with the Person world as D1 and checks the typed answers, zero writes and zero snapshot/R2/provider traffic. Offline only.
import assert from 'node:assert/strict';
import {loadBundle, buildScenario, Probe} from './get-write-audit-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {world, canonize, seedPerson, bulkPersons, ownerName, films, credit, exec, rows, reindex, merge, INDEX_DDL} from './support/person-search-fixture.mjs';

const TA = 'person:tmdb_actor/190', TD = 'person:tmdb_director/190', H = 'person:actor/hong-gil-dong';
const file = world();
for (const [id, name] of [[TA, 'Clint Eastwood'], [TD, 'Clint Eastwood'], [H, 'Hong Gil-dong']]) await seedPerson(file, id, [name]);
bulkPersons(file, Array.from({length: 6}, (_, i) => ['person:tmdb_actor/' + (900 + i), 'Bundle Filler ' + i]));
ownerName(file, TA, 'Клинт Иствуд');
films(file, ['film:b/0001', 'film:b/0002']);
exec(file, [credit(TA, TA, 'film:b/0001', 'actor'), credit(TD, TD, 'film:b/0002', 'director')].join('\n'));
await merge(file, [TA, TD]);
const SURVIVOR = rows(file, `SELECT person_id FROM person_record WHERE record_id='${TA}'`)[0].person_id;
canonize(file);
exec(file, INDEX_DDL);
await reindex(file, [SURVIVOR, H, ...Array.from({length: 6}, (_, i) => 'person:tmdb_actor/' + (900 + i))]);
exec(file, "INSERT INTO person_search_state (id,state) VALUES (1,'open')");

const bundle = await loadBundle();
const probe = Probe(bundle);
const scenario = await buildScenario('d1');
const enc = encodeURIComponent;
const run = async path => {
  const result = await probe.run(scenario, [path, {}], {env: {DB: d1Standin(file)}});
  return {status: result.status, body: JSON.parse(result.body), effects: result};
};
try {
  const search = await run('/api/admin/person-search?q=' + enc('клинт'));
  assert.equal(search.status, 200, JSON.stringify(search.body));
  assert.equal(search.body.contract, 'person-search/1');
  assert.deepEqual(search.body.items.map(item => item.personId), [SURVIVOR]);
  assert.equal(search.body.items[0].name, 'Клинт Иствуд');
  const byRole = await run('/api/admin/person-search?q=' + enc(H));
  assert.equal(byRole.body.items[0].verdict, 'resolved');
  const detail = await run('/api/admin/person-id/' + enc(SURVIVOR));
  assert.equal(detail.status, 200, JSON.stringify(detail.body));
  assert.equal(detail.body.verdict, 'found');
  assert.equal(detail.body.person.name.value, 'Клинт Иствуд');
  assert.equal(detail.body.enrichment.state === 'read' || detail.body.enrichment.state === 'unavailable', true);
  const film = await run('/api/admin/person-id/' + enc(SURVIVOR) + '/filmography?limit=1');
  assert.equal(film.status, 200, JSON.stringify(film.body));
  assert.deepEqual(film.body.films.map(item => item.filmId), ['film:b/0001']);
  assert.ok(film.body.next);
  assert.equal((await run('/api/admin/person-id/' + enc('person:tmdb_actor/424242'))).status, 404);
  for (const result of [search, byRole, detail, film]) {
    assert.deepEqual(result.effects.d1, [], 'no D1 write');
    assert.deepEqual(result.effects.r2, [], 'no R2 write');
    assert.deepEqual(result.effects.r2Reads, [], 'no R2 read: the programme snapshot is never loaded');
    assert.deepEqual(result.effects.fetches, [], 'no provider lookup and no outbound request');
  }
} finally { probe.restore(); }
console.log('admin-person-bundle: ok');
