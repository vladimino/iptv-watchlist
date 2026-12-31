// AIR-1311: the owner's Russian-name rule (one Film and role, one Russian name with е, э and ё as one letter, a TMDB id on at most one side, no other namesake on the Film) and the pairs that hold one TMDB id,
// in the hourly merge, on the real data shape: the Letterboxd record shows an AI Russian name (`person_localization_source`), the TMDB record holds TMDB's spellings as stored names.
// The real migration chain, merge writer and search index builder. Offline: no Cloudflare, TMDB, model or production.
import assert from 'node:assert/strict';
import {d1Standin} from './d1-standin.mjs';
import {exec, rows, q, rev, writeEnv, AT} from './support/person-search-fixture.mjs';
import {russianNameWorld as world, lb, tm, MERGED, REFUSED, CLAIMS} from './support/person-russian-name-fixture.mjs';
import {adminHarness} from './support/person-duplicates-fixture.mjs';
import {mergeDuplicatePeople, PERSON_DUPLICATE_PROJECTION} from '../src/person-duplicate-sweep.js';
import {mergePersons} from '../src/canonical-person-membership.js';
import {russianVariants} from '../src/domain/canonical-person-membership.js';

assert.deepEqual(russianVariants('цунэхико').sort(), ['цунехико', 'цунэхико']);
assert.equal(russianVariants('сергей').length, 4);
assert.ok(russianVariants('е'.repeat(30)).length <= 2, 'never an explosion of lookups');

const holder = (file, record) => rows(file, `SELECT person_id FROM person_record WHERE record_id=${q(record)}`)[0].person_id;
const log = console.log, warn = console.warn;
const run = async file => { console.log = console.warn = () => {}; try { return await mergeDuplicatePeople({DB: d1Standin(file), PERSON_AUTO_MERGE: 'on'}); } finally { console.log = log; console.warn = warn; } };

const file = await world();
// what the owner sees of the Letterboxd record is the AI name of the term index
assert.deepEqual(rows(file, `SELECT term FROM person_search_term WHERE kind='name' AND person_id=${q(lb('shido-nakamura-1'))} AND (src_mask&1)<>0`), [{term: 'сидо накамура'}]);
exec(file, `INSERT INTO projection_run (projection,summary_json) VALUES ('${PERSON_DUPLICATE_PROJECTION}','{"rule":2,"run":"run1","doneRun":"run1","pending":[],"skip":[]}');`);
// a third holder by a stored alias only: its name is not shown, and the pair stays with the owner
assert.deepEqual(rows(file, `SELECT src_mask FROM person_search_term WHERE kind='name' AND person_id=${q(lb('hidden-third'))} AND term='яков скрытый'`), [{src_mask: 8}]);
const view = await (await adminHarness(file).fetch('/api/admin/people/duplicates')).json();
const listed = list => list.map(pair => [...pair].sort().join(' ')), hidden = [lb('hidden'), tm(505)].sort().join(' ');
assert.ok(listed(view.pairs).includes(hidden) && !listed(view.auto).includes(hidden), JSON.stringify(view));
const first = await run(file);
assert.deepEqual([first.state, first.failed, first.left], ['done', 0, 0], JSON.stringify(first));
for (const [slug, , , id] of MERGED) assert.equal(holder(file, lb(slug)), holder(file, tm(id)), slug);
// every claim of the catalogue, outside the programme too
for (const [a, , b] of CLAIMS) assert.equal(holder(file, a), holder(file, b), a);
for (const [slug, , , id] of REFUSED) assert.notEqual(holder(file, lb(slug)), holder(file, tm(id)), slug);
assert.equal(first.merged, MERGED.length + CLAIMS.length, JSON.stringify(first));
assert.equal((await run(file)).state, 'rested');

// the writer proves the Russian-name rule itself
const second = await world();
const direct = ids => mergePersons(writeEnv(second), {mergeId: 'test:' + ids.join(), personIds: [...ids].sort(), expectedRevisions: Object.fromEntries(ids.map(id => [id, rev(second, id)])), basis: 'co_credit', sameFilmName: true, at: AT}).then(() => null, error => error.code);
for (const [slug, , , id] of REFUSED) assert.equal(await direct([lb(slug), tm(id)]), 'person_merge_unproven', slug);
assert.equal(await direct([lb('tsunehiko-kamijo'), tm(20334)]), null);
console.log('person duplicate russian name: ok');
