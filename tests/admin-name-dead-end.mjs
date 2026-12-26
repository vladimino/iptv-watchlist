// AIR-1151 (ADR 0273 amendment 9): GET /api/admin/people/name-dead-end of the BUILT Worker over the real migration chain: who is listed (automatic enrichment can do nothing more), who is not
// (pending lookup or AI, a Russian name, outside the owner's Films, billed after TOP_BILLED), the keyset walk, and that nothing is written. Offline only.
import assert from 'node:assert/strict';
import {world, canonize, seedPerson, ownerName, credit, exec, films, q, AT} from './support/person-search-fixture.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import * as Statements from '../src/admin-name-dead-end.js';
import {stageSql} from './support/flipped-personal.mjs';
import fs from 'node:fs';
import {adminHarness} from './support/person-duplicates-fixture.mjs';

const actor = slug => 'person:actor/' + slug, keyed = n => 'person:tmdb_actor/' + n;
// [id, film, ordinal, cohort of the membership row, name rows as [source, status, reason], listed]
const CASES = [
  [actor('nobody'), 'film:wl', 0, 'history', [['tmdb', 'due', 'new_person'], ['wikidata', 'due', 'new_person']], false], // has a Latin name: AI can still translate
  [actor('new-named'), 'film:wl', 1, 'new', [['tmdb', 'not_applicable', 'no_proven_key']], true],
  [actor('new-pending-no-key'), 'film:seen', 0, 'new', [['wikidata', 'due', 'new_person']], true],
  [keyed(1), 'film:seen', 1, 'new', [['tmdb', 'complete_with_gaps', 'no_russian_name']], true],
  [keyed(2), 'film:rated', 0, 'history', [['tmdb', 'complete_with_gaps', 'no_russian_name']], false], // AI pending
  [keyed(3), 'film:rated', 1, 'history', [['tmdb', 'complete_with_gaps', 'no_russian_name'], ['ai', 'complete_with_gaps', 'model_null']], true],
  [keyed(4), 'film:rated', 2, 'new', [['tmdb', 'due', 'new_person']], false], // lookup pending
  [keyed(5), 'film:wl', 2, 'new', [['tmdb', 'complete', 'written']], false],
  [keyed(6), 'film:rated', 3, 'history', [['tmdb', 'complete_with_gaps', 'no_russian_name'], ['ai', 'complete', 'written']], true], // the translation is over and left no Russian name
  [keyed(7), 'film:rated', 4, 'history', [['tmdb', 'complete_with_gaps', 'no_russian_name'], ['ai', 'not_applicable', 'no_original']], true],
  [keyed(8), 'film:rated', 5, 'history', [['tmdb', 'complete_with_gaps', 'no_russian_name'], ['ai', 'due', 'model_failed']], false],
  [actor('unheld-tmdb'), 'film:seen', 2, 'history', [['tmdb', 'not_applicable', 'no_proven_key'], ['wikidata', 'not_applicable', 'no_proven_key']], true], // a key is asserted and not held
  [actor('unheld-wikidata'), 'film:seen', 3, 'history', [['tmdb', 'not_applicable', 'no_proven_key'], ['wikidata', 'not_applicable', 'no_proven_key']], true],
  [actor('russian'), 'film:wl', 3, 'new', [['tmdb', 'not_applicable', 'no_proven_key']], false],
  [actor('eleventh'), 'film:wl', 10, 'new', [['tmdb', 'not_applicable', 'no_proven_key']], false],
  [actor('other-film'), 'film:out', 0, 'new', [['tmdb', 'not_applicable', 'no_proven_key']], false],
];
// More than one batch of scope Films, sorting before the others: the first listed Person is credited there and again in film:wl.
const FILLER = Array.from({length: 35}, (_, i) => 'film:aa' + String(i).padStart(2, '0'));
const file = world();
// ADR 0311: the real view, so the plan check below covers the removal condition.
const removal = fs.readFileSync('migrations/0113_film_catalog_removal.sql', 'utf8');
exec(file, removal.slice(removal.indexOf('CREATE TABLE'), removal.indexOf('CREATE TRIGGER')));
films(file, ['film:wl', 'film:seen', 'film:rated', 'film:out', ...FILLER]);
for (const [id] of CASES) await seedPerson(file, id, ['Name ' + id.split('/')[1]]);
ownerName(file, actor('russian'), 'Русское Имя');
exec(file, [
  ...CASES.flatMap(([id, film, ordinal, cohort, names], at) => [credit(id, id, film, 'actor', ordinal),
    `INSERT INTO person_enrichment_state (person_id,part,source,status,reason,cohort,due_since,updated_at) VALUES (${q(id)},'person','*','active','check_membership',${q(cohort)},${q(AT)},${q(AT)});`,
    ...names.map(([source, status, reason]) => `INSERT INTO person_enrichment_state (person_id,part,source,status,reason,cohort,due_since,updated_at) VALUES (${q(id)},'name',${q(source)},${q(status)},${q(reason)},${q(cohort)},${q(AT)},${q(AT)});`)]),
  credit(actor('new-named'), actor('new-named'), FILLER[0], 'director', 0),
  ...['film:wl', ...FILLER].map(id => `INSERT INTO watchlist_film (film_id,updated_at) VALUES (${q(id)},${q(AT)});`),
  ...[['film:seen', 'watched', 1], ['film:rated', 'rating', 4]].map(([film, kind, value], i) =>
    `INSERT INTO personal_fact (film_id,kind,value,observed_at,source,source_key,observation_id,rev,updated_at) VALUES (${q(film)},${q(kind)},${value},${q(AT)},'owner',${q('k' + i)},${q(String(i).repeat(64))},1,${q(AT)});`),
].join('\n'));
exec(file, "UPDATE owner_review_authority SET mode='d1',generation=5,writes='open' WHERE id=1;");
const unheld = (slug, scheme, value) => `INSERT INTO person_record_external_id (record_id,person_id,scheme,value,trusted,conflicting,source,obtained,observed_at) VALUES (${q(actor(slug))},${q(actor(slug))},${q(scheme)},${q(value)},0,1,'tmdb','credit',${q(AT)});`;
exec(file, unheld('unheld-tmdb', 'tmdb_person', '900') + unheld('unheld-wikidata', 'wikidata', 'Q900') + stageSql('A'));
canonize(file);

const {fetch, access} = adminHarness(file);
async function walk(limit) {
  const seen = [];
  let cursor = null, pages = 0, rowsMax = 0;
  do {
    const before = access.stats.read;
    const response = await fetch('/api/admin/people/name-dead-end?limit=' + limit + (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''));
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.equal(body.contract, 'admin-name-dead-end/1');
    seen.push(...body.items.map(item => item.personId));
    rowsMax = Math.max(rowsMax, access.stats.read - before);
    cursor = body.nextCursor;
    assert.ok(++pages < 20);
  } while (cursor);
  return {seen, rowsMax};
}
const expected = CASES.filter(item => item[5]).map(item => item[0]).sort();
for (const limit of [1, 25]) assert.deepEqual((await walk(limit)).seen.slice().sort(), expected, 'limit ' + limit + ': each listed Person once');
assert.equal(access.seen.written, 0);
assert.ok(access.seen.statements.every(text => /^\s*(SELECT|WITH)\b/i.test(text)), 'the read writes nothing');
assert.ok(access.seen.statements.every(text => !/published_epg_document/.test(text)), 'no programme document');
assert.equal((await fetch('/api/admin/people/name-dead-end?cursor=junk')).status, 400);
// The cost of a request: every statement reaches its tables by an index, from a bounded list of Films or People. No statement walks a table of the catalogue.
for (const [name, text] of Object.entries(Statements).filter(([name]) => name.endsWith('_SQL'))) {
  const run = sqliteSync([file], {input: 'EXPLAIN QUERY PLAN ' + text.replace(/\?/g, "'[]'") + ';', encoding: 'utf8'});
  assert.equal(run.status, 0, run.stderr);
  const plan = run.stdout.split('\n').map(line => line.replace(/^[\s|`-]+/, '')).filter(Boolean);
  assert.ok(plan.some(detail => detail.startsWith('SEARCH ')), name + ': ' + run.stdout);
  const walks = plan.filter(detail => /^SCAN /.test(detail) && !/^SCAN (j VIRTUAL TABLE|\(subquery)/.test(detail));
  assert.deepEqual(walks, [], name + ': ' + plan.join(' | '));
}
// Watched or Watchlist that cannot be read refuses the list: a narrower scope is never served as the whole one.
exec(file, "UPDATE personal_stage SET state='closed' WHERE stage='A';");
const refused = await (await fetch('/api/admin/people/name-dead-end')).json();
assert.deepEqual([refused.items, refused.nextCursor, /^personal_/.test(refused.unavailable?.reason)], [[], null, true], JSON.stringify(refused));
exec(file, "UPDATE personal_stage SET state='open' WHERE stage='A';");
console.log('admin-name-dead-end: ok, rows read per page at most ' + (await walk(20)).rowsMax);
