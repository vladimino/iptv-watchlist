// AIR-1310 (ADR 0296 amendment): People with one full name and one shared Film merge by themselves; everything else stays with the owner. The built Worker's read route, the real merge writer, ledger and undo.
// Offline scratch sqlite only: no Cloudflare, provider or model.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {duplicatesWorld, adminHarness, LB, TMDB, OTHER} from './support/person-duplicates-fixture.mjs';
import {exec, rows, rev, ownerName, reindex, bulkPersons, AT} from './support/person-search-fixture.mjs';
import {d1Standin} from './d1-standin.mjs';
import {mergeDuplicatePeople, PERSON_DUPLICATE_PROJECTION} from '../src/person-duplicate-sweep.js';
import {mergePersons} from '../src/canonical-person-membership.js';
import {readNamesakes} from '../src/person-same-film-facts.js';
import {PersonSearchIndex} from '../src/person-search-index-access.js';
import {judgeSameFilmName} from '../src/domain/canonical-person-membership.js';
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
  vm.runInContext(escapeSource + '\n' + source + '\nglobalThis.api={adminDuplicates,adminDuplicatesBind,adminDuplicatesSync,adminDuplicatesClick,adminDuplicatesMarkup};', ctx);
  const host = {innerHTML: '', hidden: true, addEventListener() {}};
  const wait = async done => { for (let i = 0; i < 500 && !done(); i += 1) await new Promise(resolve => setTimeout(resolve, 20)); };
  ctx.api.adminDuplicatesBind(host, () => {}, {fetch});
  ctx.api.adminDuplicatesSync({view: 'people', q: ''});
  await wait(() => /pl-row/.test(host.innerHTML));
  assert.match(host.innerHTML, /Объединятся сами после включения, пар: 1</);
  assert.doesNotMatch(host.innerHTML, /data-duplicate="person:actor\/jet-li"/);
  await ctx.api.adminDuplicatesClick({target: {closest: selector => (selector === '[data-auto-list]' ? {} : null)}});
  assert.match(host.innerHTML, /data-duplicate="person:actor\/jet-li"/);
  assert.match(host.innerHTML, />Скрыть объединяемые</);
  // With nothing left to the owner, the auto line is not followed by «no duplicates».
  assert.doesNotMatch(ctx.api.adminDuplicatesMarkup({...ctx.api.adminDuplicates, pairs: [], dismissed: []}), /дублей нет/);
  assert.match(ctx.api.adminDuplicatesMarkup({...ctx.api.adminDuplicates, pairs: [], auto: [], dismissed: [['a', 'b']]}), /дублей нет/);
  assert.match(host.innerHTML, /2 фильма vs 2 фильма<\/span>/, 'both counts of a pair, on the role line');
  assert.match(host.innerHTML, /<p class="pl-manual">Проверить вручную<\/p><ul/, 'the manual lines start under their own caption');
  assert.doesNotMatch(ctx.api.adminDuplicatesMarkup({...ctx.api.adminDuplicates, autoListed: false}), /pl-manual/, 'only when the auto list is unfolded');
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
assert.deepEqual([first.state, first.merged, first.failed, first.left], ['done', 1, 0, 0], JSON.stringify(first));
assert.equal(holder(file, JET_L), holder(file, JET_T));
assert.deepEqual(merges(file).map(row => [row.basis, row.kind, row.merge_id.split(':')[0]]), [['co_credit', 'merge', 'same_film_name']]);
for (const [a, b] of [[AMB_X, AMB_Y], [AMB_X, AMB_Z], [TWIN_A, TWIN_B], [NO_L, NO_T], [LB, TMDB]]) assert.notEqual(holder(file, a), holder(file, b), a + ' ' + b);
assert.equal((await mergeDuplicatePeople(env(file))).state, 'rested', 'judged once per published run');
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

// ---- no cap of its own: every group of every programme Film in one call; the platform's limit stops it and the next call merges the rest ----
{
  const id = n => 'person:tmdb_actor/' + (7000 + n), twin = n => 'person:actor/twin-' + n;
  const extra = {films: [['film:hero', 'Hero']], published: ['hero'], people: Array.from({length: 12}, (_, n) => [[twin(n), 'Twin Number ' + n, 'actor', 'film:hero'], [id(n), 'Twin Number ' + n, 'actor', 'film:hero']]).flat()};
  const make = async () => {
    const file = await duplicatesWorld(extra);
    exec(file, fs.readFileSync('migrations/0110_background_pause.sql', 'utf8').match(/CREATE TABLE background_pause[\s\S]*?;\n/)[0]);
    return file;
  };
  const all = await make();
  const counted = d1Standin(all);
  let queries = 0;
  const count = statement => new Proxy(statement, {get: (target, key) => (key === 'bind' ? (...args) => count(target.bind(...args)) : ['all', 'first', 'run'].includes(key) ? (...args) => { queries += 1; return target[key](...args); } : typeof target[key] === 'function' ? target[key].bind(target) : target[key])});
  const whole = await mergeDuplicatePeople({...env(all), DB: new Proxy(counted, {get: (target, key) => (key === 'prepare' ? sql => count(target.prepare(sql)) : key === 'batch' ? statements => { queries += 1; return target.batch(statements); } : typeof target[key] === 'function' ? target[key].bind(target) : target[key])})}, {now: Date.parse(AT)});
  assert.deepEqual([whole.state, whole.merged, whole.left], ['done', 12, 0], JSON.stringify(whole));
  console.log('duplicate merge: D1 queries for one judgment and 12 merges:', queries);

  // The platform refuses after three merges: nothing is skipped, the rest is stored and merged without judging again.
  const cut = await make();
  const db = d1Standin(cut);
  let batches = 0;
  const limited = {...env(cut), DB: new Proxy(db, {get: (target, key) => (key === 'batch' ? async statements => { if (batches >= 3) throw new Error('Too many API requests by single Worker invocation.'); batches += 1; return target.batch(statements); } : typeof target[key] === 'function' ? target[key].bind(target) : target[key])})};
  const state = () => JSON.parse(rows(cut, `SELECT summary_json FROM projection_run WHERE projection='${PERSON_DUPLICATE_PROJECTION}'`)[0].summary_json);
  const stopped = await mergeDuplicatePeople(limited, {now: Date.parse(AT)});
  assert.equal(stopped.state, 'stopped', JSON.stringify(stopped));
  assert.ok(stopped.merged >= 1 && stopped.left === 12 - stopped.merged && stopped.failed === 0, JSON.stringify(stopped));
  assert.deepEqual([state().pending.length, state().skip.length, state().doneRun], [stopped.left, 0, null]);
  const rest = await mergeDuplicatePeople(env(cut), {now: Date.parse(AT)});
  assert.deepEqual([rest.state, rest.films, rest.merged, rest.failed, rest.left], ['done', 0, stopped.left, 0, 0], JSON.stringify(rest));
  assert.deepEqual([state().pending, state().doneRun], [[], 'run1']);
  assert.equal((await mergeDuplicatePeople(env(cut))).state, 'rested');
}

// ---- review of PR 2620: who is offered, on which names, the whole chain, and a cursor that never sticks ----
{
  const id = n => 'person:tmdb_actor/' + n;
  const F = 'person:actor/low-bill', G = id(2001), H = 'person:actor/hal-roy', I = id(2002), D = 'person:actor/dee-real', E = id(2003), A = 'person:actor/aaa-link', B = id(2004), C = id(2005), J = 'person:actor/jo-kim', K = id(2006);
  const fillers = Array.from({length: 10}, (_, n) => [id(3000 + n), 'Filler ' + n, 'actor', 'film:hero']);
  const extra = {
    films: [['film:hero', 'Hero'], ['film:kingdom', 'Kingdom']],
    published: ['hero'],
    people: [...fillers, [F, 'Low Bill', 'actor', 'film:hero'], [G, 'Low Bill', 'actor', 'film:hero'], [H, 'Hal Roy', 'actor', 'film:hero'], [I, 'Hal Roy', 'actor', 'film:hero'],
      [J, 'Jo Kim', 'actor', 'film:hero'], [K, 'Jo Kim', 'actor', 'film:hero'], [D, 'Dee Real', 'actor', 'film:hero'], [E, ['Aaa Alias', 'Dee Real'], 'actor', 'film:hero'], [A, 'Aaa Link', 'actor', 'film:hero'], [B, 'Aaa Link', 'actor', 'film:hero'], [C, 'Ccc Other', 'actor', 'film:kingdom']],
    credits: [[B, 'film:kingdom', 'actor', 2]],
  };
  const make = async () => {
    const file = await duplicatesWorld(extra);
    exec(file, fs.readFileSync('migrations/0110_background_pause.sql', 'utf8').match(/CREATE TABLE background_pause[\s\S]*?;\n/)[0]);
    // B and C also share the name the owner gave them, so C is reached only through B
    ownerName(file, B, 'Бета Имя');
    ownerName(file, C, 'Бета Имя');
    await reindex(file, [B, C]);
    return file;
  };
  const file = await make();
  const view = await (await adminHarness(file).fetch('/api/admin/people/duplicates')).json();
  const has = (list, a, b) => sorted(list).includes([a, b].sort().join(' | '));
  assert.ok(has(view.auto, F, G), 'billed past the tenth place: every credit counts, for the preview as for the merge');
  assert.ok(has(view.auto, H, I));
  assert.ok(has(view.pairs, D, E) && !has(view.auto, D, E), 'a stored alias alone never merges');
  assert.ok(has(view.pairs, A, B) && !has(view.auto, A, B), 'the chain A-B-C is judged whole: A and C share no name');
  const refused = async pair => assert.rejects(mergePersons(env(file), {mergeId: 'x:' + pair.join(), personIds: pair, expectedRevisions: Object.fromEntries(pair.map(p => [p, rev(file, p)])), basis: 'co_credit', sameFilmName: true, at: AT}), {code: 'person_merge_unproven'});
  await refused([D, E]);
  await refused([A, B]);
  assert.equal(merges(file).length, 0);
  const run = await mergeDuplicatePeople(env(file), {now: Date.parse(AT)});
  assert.equal(run.merged, 3, 'exactly what the preview listed');
  for (const [left, right] of [[F, G], [H, I], [J, K]]) assert.equal(holder(file, left), holder(file, right));
  for (const [left, right] of [[D, E], [A, B], [B, C]]) assert.notEqual(holder(file, left), holder(file, right));

  // A group the writer fails on is remembered and never holds the later ones back.
  const stuck = await make();
  const db = d1Standin(stuck);
  const failing = {...env(stuck), DB: new Proxy(db, {get: (target, key) => (key === 'batch' ? async () => { throw new Error('FOREIGN KEY constraint failed'); } : typeof target[key] === 'function' ? target[key].bind(target) : target[key])})};
  const state = () => JSON.parse(rows(stuck, `SELECT summary_json FROM projection_run WHERE projection='${PERSON_DUPLICATE_PROJECTION}'`)[0].summary_json);
  const failedRun = await mergeDuplicatePeople(failing, {now: Date.parse(AT)});
  assert.deepEqual([failedRun.state, failedRun.failed, failedRun.left], ['done', 3, 0]);
  assert.deepEqual([state().skip.length, state().pending, state().doneRun], [3, [], 'run1'], 'every group was tried once');

  // An «unavailable» answer can hide a platform message: the group is not skipped, it stays pending and is merged by a later call.
  const busy = await make();
  const busyDb = d1Standin(busy);
  const unavailable = {...env(busy), DB: new Proxy(busyDb, {get: (target, key) => (key === 'batch' ? async () => { throw new Error('D1_ERROR: internal error'); } : typeof target[key] === 'function' ? target[key].bind(target) : target[key])})};
  const busyState = () => JSON.parse(rows(busy, `SELECT summary_json FROM projection_run WHERE projection='${PERSON_DUPLICATE_PROJECTION}'`)[0].summary_json);
  const down = await mergeDuplicatePeople(unavailable, {now: Date.parse(AT)});
  assert.deepEqual([down.state, down.merged, down.left], ['stopped', 0, 3], JSON.stringify(down));
  assert.deepEqual([busyState().skip, busyState().pending.length, busyState().doneRun], [[], 3, null]);
  const back = await mergeDuplicatePeople(env(busy), {now: Date.parse(AT)});
  assert.deepEqual([back.state, back.merged, back.left], ['done', 3, 0], JSON.stringify(back));

  // A name of more than the cap identifies nobody elsewhere, but the People already in hand are still paired.
  const crowded = await readNamesakes(null, [F, G], async () => [{term: 'x', person_id: F, src_mask: 4, other_id: null}, {term: 'x', person_id: G, src_mask: 8, other_id: null}]);
  assert.deepEqual(crowded, [{term: 'x', ids: [F, G], auto: false}]);
  const query = PersonSearchIndex.namesakesOf(JSON.stringify([F]), 1);
  assert.deepEqual((await db.prepare(query.sql).bind(...query.params).all()).results.map(row => [row.person_id, row.other_id]), [[F, null]], 'the real statement answers a crowded name with no other holder');
}

// ---- second review of PR 2620 ----
{
  const id = n => 'person:tmdb_actor/' + n;
  const J = 'person:actor/jo-kim', K = id(2006), L = 'person:actor/lee-one', M = id(2007);
  const file = await duplicatesWorld({films: [['film:hero', 'Hero']], published: ['hero'],
    people: [[J, 'Jo Kim', 'actor', 'film:hero'], [K, 'Jo Kim', 'actor', 'film:hero'], [L, 'Lee One', 'actor', 'film:hero'], [M, 'Lee Two', 'director', 'film:hero']]});
  // one machine-written Russian name over two different originals, in two roles (in one role the owner's Russian-name rule of AIR-1311 merges them)
  ownerName(file, L, 'Общее Имя');
  ownerName(file, M, 'Общее Имя');
  await reindex(file, [L, M]);
  // fifty more holders of the name of J and K
  bulkPersons(file, Array.from({length: 50}, (_, n) => ['person:actor/crowd-' + n, null]));
  exec(file, Array.from({length: 50}, (_, n) => `INSERT INTO person_search_term (kind,term,person_id,name_id,src_mask) VALUES ('name','jo kim','person:actor/crowd-${n}',0,4);`).join('\n'));
  const view = await (await adminHarness(file).fetch('/api/admin/people/duplicates')).json();
  for (const [a, b] of [[J, K], [L, M]]) {
    assert.ok(sorted(view.pairs).includes([a, b].sort().join(' | ')), 'offered to the owner: ' + a);
    assert.ok(!sorted(view.auto).includes([a, b].sort().join(' | ')), 'never merged by itself: ' + a);
    await assert.rejects(mergePersons(env(file), {mergeId: 'y:' + a, personIds: [a, b].sort(), expectedRevisions: {[a]: rev(file, a), [b]: rev(file, b)}, basis: 'co_credit', sameFilmName: true, at: AT}), {code: 'person_merge_unproven'});
  }
  const film = ['film:x'], person = (pid, names, originals) => ({id: pid, names, originals, films: film, keys: [], rejected: [], split: false});
  assert.equal(judgeSameFilmName({persons: [person('person:a', ['n'], ['one']), person('person:b', ['n'], ['two'])]})[0].refused, 'originals_differ');
  assert.equal(judgeSameFilmName({persons: [person('person:a', ['n'], ['one']), person('person:b', ['n'], [])]})[0].refused, null);

  // The cap sits inside the lookup value: a crowded name seeks no holder at all.
  const query = PersonSearchIndex.namesakesOf(JSON.stringify([J]), 50);
  assert.match(query.sql, /n\.term=CASE WHEN a\.holders<=\? THEN a\.term END/);
  assert.doesNotMatch(query.sql, /ON a\.holders<=\?/);
  const db = d1Standin(file);
  assert.deepEqual((await db.prepare(query.sql).bind(...query.params).all()).results.map(row => row.other_id), [null]);
}

// ---- production shape (Jet Li): a TMDB record whose «original» is the Cyrillic localization ----
{
  const L = 'person:actor/jet-li', T = 'person:tmdb_actor/1336';
  const file = await duplicatesWorld({films: [['film:hero', 'Hero'], ['film:kingdom', 'Kingdom']], published: ['hero'],
    people: [[L, 'Jet Li', 'actor', 'film:hero'], [T, 'Джет Ли', 'actor', 'film:kingdom']], credits: [[L, 'film:kingdom', 'actor', 3], [T, 'film:hero', 'actor', 3]]});
  ownerName(file, L, 'Джет Ли');
  await reindex(file, [L]);
  exec(file, `INSERT INTO person_search_term (kind,term,person_id,name_id,src_mask) VALUES ('name','jet li','${T}',9,8);`);
  const masks = id => Object.fromEntries(rows(file, `SELECT term,src_mask FROM person_search_term WHERE kind='name' AND person_id='${id}'`).map(row => [row.term, row.src_mask]));
  assert.ok(masks(L)['jet li'] & 4, 'the Latin record has a Latin original');
  assert.ok(masks(T)['джет ли'] & 4, 'the TMDB record has a Cyrillic one');
  const view = await (await adminHarness(file).fetch('/api/admin/people/duplicates')).json();
  assert.deepEqual(sorted(view.auto).filter(pair => pair.includes('jet-li')), [L + ' | ' + T]);
  const film = ['film:x'], person = (pid, originals) => ({id: pid, names: ['n'], originals, films: film, keys: [], rejected: [], split: false});
  const verdict = (a, b) => judgeSameFilmName({persons: [person('person:a', a), person('person:b', b)]})[0].refused;
  assert.equal(verdict(['jet li'], ['джет ли']), null);
  assert.equal(verdict(['李连杰'], ['jet li']), 'originals_differ', 'two scripts are two names: the owner decides');
}

// ---- TMDB's own original_name decides, not the derived Cyrillic one (two roles: in one, the Russian-name rule of AIR-1311 would apply) ----
{
  const A = 'person:actor/lee-way', B = 'person:tmdb_actor/502';
  const file = await duplicatesWorld({films: [['film:hero', 'Hero'], ['film:kingdom', 'Kingdom']], published: ['hero'],
    people: [[A, 'Ли Вэй', 'actor', 'film:hero'], [B, 'Ли Вэй', 'director', 'film:kingdom']], credits: [[A, 'film:kingdom', 'actor', 3], [B, 'film:hero', 'director', 3]]});
  const view = async () => (await adminHarness(file).fetch('/api/admin/people/duplicates')).json();
  const merging = async () => (await view()).auto.some(pair => pair.includes(A));
  assert.equal(await merging(), true, 'no stored original: the derived one is compared as before');
  for (const [id, value] of [[A, 'Lee Way'], [B, 'Li Wei']]) exec(file, `INSERT INTO person_record_alias (record_id,person_id,kind,value,source,type,observed_at) VALUES ('${id}','${id}','original_name','${value}','tmdb','original_name','${AT}');`);
  const answer = await view();
  assert.equal(await merging(), false, 'two different originals never merge');
  assert.ok(answer.pairs.some(pair => pair.includes(A) && pair.includes(B)), 'the owner is still offered the pair');
}

// ---- the film count beside a name: in the pair lines and in the Person search rows ----
{
  const source = ['client', 'person-name-client', 'person-client', 'person-owner-client', 'person-view', 'person-merge-view', 'person-merge-client', 'person-duplicates'].map(f => fs.readFileSync('src/admin/' + f + '.js', 'utf8')).join('\n');
  const escapeSource = fs.readFileSync('public/admin.js', 'utf8').match(/function adminEscape\(value\) \{[\s\S]*?\n\}/)[0];
  const ctx = vm.createContext({console, URL, URLSearchParams, Promise, JSON, Object, Array, Number, String, Map, Set, Intl, Date, encodeURIComponent, setTimeout, clearTimeout, AbortController});
  vm.runInContext(escapeSource + '\n' + source + '\nglobalThis.api={adminPersonFilmCount,adminPersonSearchView,adminPersonRowLink};', ctx);
  assert.deepEqual([1, 2, 5, 11, 21, 25].map(ctx.api.adminPersonFilmCount), ['1 фильм', '2 фильма', '5 фильмов', '11 фильмов', '21 фильм', '25 фильмов']);
  const file = await world();
  const {fetch: admin} = adminHarness(file);
  const answer = await admin('/api/admin/person-search?q=' + encodeURIComponent('Jet Li'));
  const view = ctx.api.adminPersonSearchView({ok: answer.ok, body: await answer.json()});
  assert.deepEqual(view.items.map(item => [item.id, item.films]).sort(), [[JET_L, 2], [JET_T, 2]].sort());
  assert.match(ctx.api.adminPersonRowLink(JET_L, '#', '', 'Jet Li', ['actor'], '', undefined, 2), /<span class="pl-role">актёр · 2 фильма<\/span>/);
}

console.log('person duplicate merge OK');
