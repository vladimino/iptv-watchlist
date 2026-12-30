// AIR-1310 (ADR 0296 amendment): People with one full name and one shared Film merge by themselves; everything else stays with the owner. The built Worker's read route, the real merge writer, ledger and undo.
// Offline scratch sqlite only: no Cloudflare, provider or model.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {duplicatesWorld, adminHarness, LB, TMDB, OTHER} from './support/person-duplicates-fixture.mjs';
import {exec, rows, rev, AT} from './support/person-search-fixture.mjs';
import {d1Standin} from './d1-standin.mjs';
import {mergeDuplicatePeople, PERSON_DUPLICATE_PROJECTION} from '../src/person-duplicate-sweep.js';
import {mergePersons} from '../src/canonical-person-membership.js';
import {previewOwnerCommand} from '../src/canonical-person-owner-preview.js';
import {confirmOwnerCommand} from '../src/canonical-person-owner-preview.js';

// The Jet Li case: a director-side Letterboxd record and a TMDB actor billed eleventh, both in two films. Then a group no rule may resolve, two different People of one source, and a pair the owner declared different.
const JET_L = 'person:actor/jet-li', JET_T = 'person:tmdb_actor/1336';
const AMB_X = 'person:actor/max-roe', AMB_Y = 'person:tmdb_actor/900', AMB_Z = 'person:tmdb_actor/901';
const TWIN_A = 'person:tmdb_actor/910', TWIN_B = 'person:tmdb_actor/911';
const NO_L = 'person:actor/ann-poe', NO_T = 'person:tmdb_actor/920';
const EXTRA = {
  films: [['film:hero', 'Hero'], ['film:kingdom', 'Kingdom']],
  published: ['hero'],
  people: [[JET_L, 'Jet Li', 'actor', 'film:hero'], [JET_T, 'Jet Li', 'actor', 'film:kingdom'], [AMB_X, 'Max Roe', 'actor', 'film:one'], [AMB_Y, 'Max Roe', 'actor', 'film:one'], [AMB_Z, 'Max Roe', 'actor', 'film:two'],
    [TWIN_A, 'Kim Lee', 'actor', 'film:two'], [TWIN_B, 'Kim Lee', 'director', 'film:two'], [NO_L, 'Ann Poe', 'actor', 'film:three'], [NO_T, 'Ann Poe', 'actor', 'film:three']],
  credits: [[JET_L, 'film:kingdom', 'director', 1], [JET_T, 'film:hero', 'actor', 11], [AMB_X, 'film:two', 'actor', 3]],
};
const world = async () => {
  const file = await duplicatesWorld(EXTRA);
  exec(file, fs.readFileSync('migrations/0110_background_pause.sql', 'utf8').match(/CREATE TABLE background_pause[\s\S]*?;\n/)[0]);
  exec(file, `INSERT INTO person_duplicate_dismissal VALUES ('${NO_L}','${NO_T}','${AT}');`);
  return file;
};
const holder = (file, record) => rows(file, `SELECT person_id FROM person_record WHERE record_id='${record}'`)[0].person_id;
const merges = file => rows(file, "SELECT merge_id,basis,kind FROM person_merge ORDER BY seq");
const env = (file, extra = {}) => ({DB: d1Standin(file), PERSON_AUTO_MERGE: 'on', ...extra});

const file = await world();
const {fetch, access} = adminHarness(file);
const get = async () => (await (await fetch('/api/admin/people/duplicates')).json());
const sorted = pairs => pairs.map(pair => pair.join(' | ')).sort();

// ---- the preview: read only, the count and the examples before anything is switched on ----
const preview = await get();
assert.deepEqual(sorted(preview.auto), sorted([[JET_L, JET_T]]), 'one name and a shared film, role and billing place ignored');
assert.equal(preview.autoEnabled, false);
assert.ok(!sorted(preview.pairs).includes(JET_L + ' | ' + JET_T), 'what merges by itself is not in the manual list');
assert.ok(sorted(preview.pairs).includes([AMB_X, AMB_Y].sort().join(' | ')), 'a group with two TMDB People stays manual');
assert.ok(sorted(preview.pairs).includes([AMB_X, AMB_Z].sort().join(' | ')));
assert.ok(sorted(preview.pairs).includes(LB + ' | ' + TMDB), 'no shared film stays manual');
assert.ok(!sorted([...preview.pairs, ...preview.auto]).includes(TWIN_A + ' | ' + TWIN_B), 'two ids of one source are never offered');
assert.deepEqual(sorted(preview.dismissed), [NO_L + ' | ' + NO_T]);
assert.equal(access.seen.written, 0);

// The list of the page: what merges by itself is unfolded only on request, and says whether it is switched on yet.
{
  const source = ['client', 'person-name-client', 'person-client', 'person-owner-client', 'person-view', 'person-merge-view', 'person-merge-client', 'person-duplicates'].map(f => fs.readFileSync('src/admin/' + f + '.js', 'utf8')).join('\n');
  const escapeSource = fs.readFileSync('public/admin.js', 'utf8').match(/function adminEscape\(value\) \{[\s\S]*?\n\}/)[0];
  const ctx = vm.createContext({console, URL, URLSearchParams, Promise, JSON, Object, Array, Number, String, Map, Set, Intl, Date, encodeURIComponent, setTimeout, clearTimeout, AbortController});
  vm.runInContext(escapeSource + '\n' + source + '\nglobalThis.api={adminDuplicates,adminDuplicatesBind,adminDuplicatesSync,adminDuplicatesClick};', ctx);
  const host = {innerHTML: '', hidden: true, addEventListener() {}};
  const wait = async done => { for (let i = 0; i < 500 && !done(); i += 1) await new Promise(resolve => setTimeout(resolve, 20)); };
  ctx.api.adminDuplicatesBind(host, () => {}, {fetch});
  ctx.api.adminDuplicatesSync({view: 'people', q: ''});
  await wait(() => /pl-row/.test(host.innerHTML));
  assert.match(host.innerHTML, /Объединятся сами после включения: 1</);
  assert.doesNotMatch(host.innerHTML, /data-duplicate="person:actor\/jet-li"/);
  await ctx.api.adminDuplicatesClick({target: {closest: selector => (selector === '[data-auto-list]' ? {} : null)}});
  assert.match(host.innerHTML, /data-duplicate="person:actor\/jet-li"/);
  assert.match(host.innerHTML, />Скрыть объединяемые</);
}

// ---- off and held: nothing is read or written ----
const never = {prepare() { throw new Error('read while off'); }};
for (const value of [undefined, 'off', 'true']) assert.equal((await mergeDuplicatePeople({DB: never, PERSON_AUTO_MERGE: value})).state, 'off');
exec(file, `INSERT INTO background_pause (process,paused,revision,changed_at,changed_by) VALUES ('people',1,1,'${AT}','t');`);
assert.equal((await mergeDuplicatePeople(env(file))).state, 'held');
assert.deepEqual(merges(file), []);
exec(file, 'DELETE FROM background_pause;');

// ---- on: exactly the obvious group, through the ledger; a second run rests ----
const first = await mergeDuplicatePeople(env(file));
assert.deepEqual([first.state, first.merged, first.failed, first.deferred], ['done', 1, 0, 0], JSON.stringify(first));
assert.equal(holder(file, JET_L), holder(file, JET_T));
assert.deepEqual(merges(file).map(row => [row.basis, row.kind, row.merge_id.split(':')[0]]), [['co_credit', 'merge', 'same_film_name']]);
for (const [a, b] of [[AMB_X, AMB_Y], [AMB_X, AMB_Z], [TWIN_A, TWIN_B], [NO_L, NO_T], [LB, TMDB]]) assert.notEqual(holder(file, a), holder(file, b), a + ' ' + b);
assert.equal((await mergeDuplicatePeople(env(file))).state, 'rested', 'one lap per published run');
assert.deepEqual((await get()).auto, []);

// ---- the owner's undo restores two People, and they are never merged again ----
const survivor = holder(file, JET_L);
const input = {action: 'undo', personId: survivor, revision: rev(file, survivor), mergeId: merges(file)[0].merge_id};
const writeEnv = {DB: d1Standin(file)};
const undo = await previewOwnerCommand(writeEnv, input);
await confirmOwnerCommand(writeEnv, {input, digest: undo.digest});
assert.notEqual(holder(file, JET_L), holder(file, JET_T));
const restart = () => exec(file, `DELETE FROM projection_run WHERE projection='${PERSON_DUPLICATE_PROJECTION}';`);
restart();
assert.equal((await mergeDuplicatePeople(env(file))).merged, 0);
assert.notEqual(holder(file, JET_L), holder(file, JET_T));
const undone = await get();
assert.deepEqual(undone.auto, []);
assert.ok(sorted(undone.pairs).includes(JET_L + ' | ' + JET_T), 'the undone pair is back with the owner');

// ---- the writer proves it again itself ----
const direct = async (target, ids) => mergePersons({DB: d1Standin(target)}, {mergeId: 'test:' + ids.join(','), personIds: ids, expectedRevisions: Object.fromEntries(ids.map(id => [id, rev(target, id)])), basis: 'co_credit', sameFilmName: true, at: AT}).then(() => null, error => error.code);
const second = await world();
assert.equal(await direct(second, [LB, TMDB]), 'person_merge_unproven', 'no shared film');
assert.equal(await direct(second, [NO_L, NO_T]), 'person_merge_unproven', 'declared different');
assert.equal(await direct(second, [AMB_Y, AMB_Z]), 'person_merge_unproven');
assert.equal(await direct(second, [AMB_X, OTHER]), 'person_merge_unproven', 'different names');
assert.deepEqual(merges(second), []);

// ---- bounded and resumable: one film and one merge a call ----
const third = await world();
let calls = 0, merged = 0;
for (; calls < 20; calls += 1) {
  const step = await mergeDuplicatePeople(env(third), {films: 1, limit: 1});
  if (step.state === 'rested') break;
  assert.ok(step.films <= 1 && step.merged <= 1);
  merged += step.merged;
}
assert.equal(merged, 1);
assert.ok(calls > 1 && calls < 20, 'the lap ends: ' + calls);

console.log('person duplicate merge OK');
