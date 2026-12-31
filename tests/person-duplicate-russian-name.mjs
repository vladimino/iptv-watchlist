// AIR-1311: the owner's Russian-name rule (one Film and role, one Russian name with е, э and ё as one letter, a TMDB id on at most one side, no other namesake on the Film) and the pairs that hold one TMDB id,
// in the hourly merge, on the real data shape: the Letterboxd record shows an AI Russian name (`person_localization_source`), the TMDB record holds TMDB's spellings as stored names.
// The real migration chain, merge writer and search index builder. Offline: no Cloudflare, TMDB, model or production.
import assert from 'node:assert/strict';
import {d1Standin} from './d1-standin.mjs';
import {exec, rows, q, rev, writeEnv, AT} from './support/person-search-fixture.mjs';
import {russianNameWorld as world, lb, tm, MERGED, REFUSED, CLAIMS} from './support/person-russian-name-fixture.mjs';
import {adminHarness} from './support/person-duplicates-fixture.mjs';
import {mergeDuplicatePeople, quietFiring, PERSON_DUPLICATE_PROJECTION} from '../src/person-duplicate-sweep.js';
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
// a failing claim or Russian-name read leaves the older rules working, is named in the log, and is tried again; D1's statement limits hold on the way
const third = await world(), lines = [];
const limits = {maxBinds: 100, exprDepth: 100, compoundSelect: 5};
const broken = async match => {
  console.log = () => {}; console.warn = line => lines.push(String(line));
  const onQuery = sql => { if (match.test(sql)) throw new Error("D1_ERROR: D1 DB is overloaded. Requests queued for too long. 'x'"); };
  try { return await mergeDuplicatePeople({DB: d1Standin(third, {...limits, onQuery}), PERSON_AUTO_MERGE: 'on'}); } finally { console.log = log; console.warn = warn; }
};
const state = () => JSON.parse(rows(third, `SELECT summary_json FROM projection_run WHERE projection=${q(PERSON_DUPLICATE_PROJECTION)}`)[0].summary_json);
const older = await broken(/n\.record_id IN \('person:tmdb_actor\/'|t\.term=j\.value$/);
assert.deepEqual([older.state, older.failed], ['done', 0], JSON.stringify(older));
assert.deepEqual([state().claimed, state().doneRun, state().partial], [false, null, true]);
assert.ok(lines.some(line => line.includes('"stage":"claims"') && line.includes('overloaded') && !line.includes("'x'")), lines.join('\n'));
assert.ok(lines.some(line => line.includes('"stage":"russian"')), lines.join('\n'));
await assert.rejects(broken(/^SELECT programme_run_id/), error => error.step === 'setup');
const again = await broken(/never matches/);
assert.deepEqual([again.state, again.failed, again.left, state().claimed, state().doneRun], ['done', 0, 0, true, 'run1'], JSON.stringify(again));
assert.equal(older.merged + again.merged, MERGED.length + CLAIMS.length);
// the quiet firing: not after the hourly tick, not beside a backlog page, one run at a time, cheap when rested, and every other early end says why
const fourth = await world();
const fire = async (minute, {now = Date.parse(AT), onQuery = null} = {}) => {
  const said = [], sqls = [];
  let backlog = 0;
  console.log = () => {}; console.warn = line => said.push(JSON.parse(line));
  const DB = d1Standin(fourth, {...limits, onQuery: sql => { sqls.push(sql); onQuery?.(sql); }});
  try { await quietFiring({DB, PERSON_AUTO_MERGE: 'on'}, {at: Date.UTC(2026, 11, 31, 10, minute), now, backlog: async () => { backlog += 1; }}); } finally { console.log = log; console.warn = warn; }
  return {backlog, said, sqls};
};
const merged = () => holder(fourth, lb(MERGED[0][0])) === holder(fourth, tm(MERGED[0][3]));
const early = await fire(11);
assert.deepEqual([early.backlog, early.sqls.length, merged()], [1, 0, false]);
exec(fourth, `INSERT INTO projection_run (projection,lease_id,lease_until) VALUES ('${PERSON_DUPLICATE_PROJECTION}','other','${new Date(Date.parse(AT) + 60000).toISOString()}')`);
const busy = await fire(26);
assert.deepEqual([busy.backlog, busy.said.map(line => [line.state, line.reason]), merged()], [0, [['busy', 'lease_held']], false]);
const unreadable = await fire(26, {onQuery: sql => { if (/canonical_person_authority/.test(sql)) throw new Error('D1_ERROR: D1 DB is overloaded.'); }});
assert.deepEqual([unreadable.backlog, unreadable.said.map(line => [line.event, line.state, line.reason])], [1, [['person_auto_merge_skipped', 'inactive', 'schema_unreadable']]]);
const paused = await fire(26, {onQuery: sql => { if (/background_pause/.test(sql)) throw new Error('D1_ERROR: D1 DB is overloaded.'); }});
assert.deepEqual(paused.said.filter(line => line.event === 'person_auto_merge_skipped').map(line => [line.state, line.reason]), [['held', 'unreadable']]);
// an expired lease is taken over and released
const worked = await fire(41, {now: Date.parse(AT) + 120000});
assert.deepEqual([worked.backlog, merged()], [0, true], JSON.stringify(worked.said));
assert.deepEqual(rows(fourth, `SELECT lease_id,lease_until FROM projection_run WHERE projection=${q(PERSON_DUPLICATE_PROJECTION)}`), [{lease_id: null, lease_until: null}]);
const rested = await fire(56);
assert.deepEqual([rested.backlog, rested.said], [1, []]);
assert.ok(rested.sqls.length <= 7 && !rested.sqls.some(sql => /^\s*(INSERT|UPDATE|DELETE)/.test(sql)), rested.sqls.join('\n'));
console.log('rested firing: D1 queries ' + rested.sqls.length);
console.log('person duplicate russian name: ok');
