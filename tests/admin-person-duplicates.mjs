// AIR-1113 (ADR 0296 decision 5): «Возможные дубли» of «Люди». The GET of the BUILT Worker over the real migration chain: which pairs are offered, nothing written, what it reads; a merge and its undo through the real
// Admin client and write route; the list of the page over a string-backed host; «Это разные люди» and «Вернуть» (AIR-1119). Offline only.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {duplicatesWorld, adminHarness, LB, TMDB, LB2, TMDB2, OUTSIDE} from './support/person-duplicates-fixture.mjs';
import {exec, rows, rev} from './support/person-search-fixture.mjs';

const file = await duplicatesWorld();
const {fetch, access} = adminHarness(file);
const get = async () => { const answer = await fetch('/api/admin/people/duplicates'); return {status: answer.status, body: await answer.json()}; };

const first = await get();
assert.equal(first.status, 200, JSON.stringify(first.body));
assert.equal(first.body.contract, 'admin-person-duplicates/1');
assert.equal(first.body.runId, 'run1');
assert.deepEqual(first.body.dismissed, []);
assert.deepEqual(first.body.pairs, [[LB2, TMDB2], [LB, TMDB], [OUTSIDE, TMDB]], 'namesakes of the programme People across the whole catalogue (AIR-1310); two native keys of one kind are never offered');
assert.deepEqual([first.body.auto, first.body.autoEnabled], [[], false], 'no shared film: nothing merges by itself');
assert.equal(access.seen.written, 0);
assert.ok(access.seen.statements.every(text => /^\s*(SELECT|WITH)\b/i.test(text)), 'the read writes nothing');
console.log('duplicates read: statements ' + access.seen.statements.length + ', rows read ' + access.stats.read);

// The rest of this file is about the programme pairs: the outside namesake leaves the index.
exec(file, `DELETE FROM person_search_term WHERE person_id='${OUTSIDE}';`);
// An index that is not open is not "no duplicates".
exec(file, "UPDATE person_search_state SET state='closed';");
const closed = await get();
assert.deepEqual([closed.body.pairs, closed.body.unavailable], [[], 'person_search_index_unbuilt']);
exec(file, "UPDATE person_search_state SET state='open';");

// Merge and undo through the real client of the Admin page and the real write route.
const sources = ['client', 'person-name-client', 'person-client', 'person-owner-client', 'person-view', 'person-merge-view', 'person-merge-client', 'person-duplicates'].map(f => fs.readFileSync('src/admin/' + f + '.js', 'utf8')).join('\n');
const escapeSource = fs.readFileSync('public/admin.js', 'utf8').match(/function adminEscape\(value\) \{[\s\S]*?\n\}/)[0];
const ctx = vm.createContext({console, URL, URLSearchParams, Promise, JSON, Object, Array, Number, String, Map, Set, Intl, Date, encodeURIComponent, setTimeout, clearTimeout, AbortController});
vm.runInContext(escapeSource + '\n' + sources + '\nglobalThis.api={adminDuplicatesRefresh,adminPersonMergeMount,adminDuplicatesDismiss,adminPersonDetailView,adminDuplicates,adminDuplicatesBind,adminDuplicatesSync,adminDuplicatesClick};', ctx);
const api = ctx.api;
const settle = () => new Promise(resolve => setTimeout(resolve, 300));
const until = async done => { for (let i = 0; i < 500 && !done(); i += 1) await new Promise(resolve => setTimeout(resolve, 20)); };

const opened = [];
const listHost = {innerHTML: '', hidden: true, addEventListener() {}};
let listReads = 0;
api.adminDuplicatesBind(listHost, (id, partner) => opened.push([id, partner]), {fetch: (path, init) => { if (path === '/api/admin/people/duplicates') listReads += 1; return fetch(path, init); }});
const duplicateReads = () => access.seen.statements.filter(text => text.includes('person_search_term')).length;
const press = name => api.adminDuplicatesClick({target: {closest: selector => (selector === name ? {} : null)}});
api.adminDuplicatesSync({view: 'films', q: ''});
await settle();
assert.equal(listReads, 0, 'nothing is computed outside «Люди»');
api.adminDuplicatesSync({view: 'people', q: ''});
await until(() => /pl-row/.test(listHost.innerHTML));
assert.equal(listReads, 1, 'read by itself, once');
for (const q of ['John', '', 'x', '']) api.adminDuplicatesSync({view: 'people', q});
await settle();
assert.equal(listReads, 1, 'a search and coming back read nothing again');
assert.equal(listHost.hidden, false);
assert.match(listHost.innerHTML, /Возможные дубли/);
assert.match(listHost.innerHTML, /<span class="pl-name">John Doe<\/span><span class="pl-role">актёр · 1 фильм vs 1 фильм<\/span>/, 'one name when both are the same');
assert.match(listHost.innerHTML, /<span class="pl-name">Джейн Роу · Jane Roe<\/span>/, 'both names when they differ');
await api.adminDuplicatesClick({target: {closest: selector => (selector === '[data-duplicate]' ? {getAttribute: name => ({'data-duplicate': LB, 'data-duplicate-partner': TMDB})[name]} : null)}});
assert.deepEqual(opened, [[LB, TMDB]]);

const card = async id => api.adminPersonDetailView({ok: true, body: await (await fetch('/api/admin/person-id/' + encodeURIComponent(id))).json()}).person;
const mount = async (id, deps = {}) => {
  let html = '<start>';
  const host = {addEventListener() {}, querySelector: selector => (selector === '[data-merge-editor]' ? {set outerHTML(value) { html = String(value); deps.onPaint?.(); }} : null)};
  const merge = api.adminPersonMergeMount(host, await card(id), {fetch, reload: async () => {}, ...deps});
  await settle();
  return {merge, press: attrs => merge.click({target: {closest: () => ({getAttribute: name => attrs[name] ?? null})}}), html: () => html};
};
const people = () => Number(rows(file, 'SELECT COUNT(DISTINCT person_id) n FROM person_record')[0].n);
const before = people();
const shown = await mount(LB);
await shown.merge.offer(TMDB);
assert.equal(shown.merge.state.phase, 'preview', JSON.stringify(shown.merge.state.error));
assert.match(shown.html(), /Объединить John Doe и John Doe\?[\s\S]*First Film[\s\S]*Second Film/, 'the confirmation shows the films of both');
assert.equal(people(), before, 'a preview writes nothing');
await shown.press({'data-merge-act': 'confirm'});
assert.equal(shown.merge.state.phase, 'result', JSON.stringify(shown.merge.state.error));
assert.equal(people(), before - 1);
const survivor = shown.merge.state.preview.effects.survivor;
assert.equal(rows(file, `SELECT COUNT(*) n FROM film_person_credit_record WHERE person_id='${survivor}'`)[0].n, 2, 'one Person with all films');
assert.deepEqual((await get()).body.pairs, [[LB2, TMDB2]]);

// The undo of the card restores two People, and the pair is offered again.
const after = await mount(survivor);
const [entry] = after.merge.state.ledger.items;
await after.press({'data-merge-act': 'undo', 'data-merge-id': entry.mergeId});
assert.equal(after.merge.state.phase, 'preview', JSON.stringify(after.merge.state.error));
await after.press({'data-merge-act': 'confirm'});
assert.equal(after.merge.state.phase, 'result', JSON.stringify(after.merge.state.error));
assert.equal(people(), before);
assert.deepEqual((await get()).body.pairs, [[LB2, TMDB2], [LB, TMDB]]);
assert.ok(rev(file, LB) > 0);

// A refusal of the pair is told in words.
const refused = await mount('person:tmdb_actor/101');
await refused.merge.offer('person:tmdb_actor/102');
assert.equal(refused.merge.state.phase, 'refused');
assert.match(refused.html(), /это один человек, поэтому слияния нет/);
assert.doesNotMatch(refused.html(), />person_[a-z_]+</);
// The answers of the previews come out of order: only the latest pair is ever shown or confirmed, on one controller and after the card is mounted again.
const THIRD = 'person:tmdb_actor/101';
const held = [];
const slowFetch = (path, init = {}) => {
  const command = init.body ? JSON.parse(init.body) : null;
  if (command && command.ownerPreview && command.ownerPreview.personIds && command.ownerPreview.personIds.includes(TMDB)) {
    return new Promise(resolve => held.push(() => resolve(fetch(path, init))));
  }
  return fetch(path, init);
};
for (const remount of [false, true]) {
  let html = '';
  const host = {addEventListener() {}, removeEventListener() {}, querySelector: selector => (selector === '[data-merge-editor]' ? {set outerHTML(value) { html = String(value); }} : null)};
  const person = await card(LB);
  const sent = [];
  const watched = (path, init = {}) => { const command = init.body ? JSON.parse(init.body) : null; if (command && command.ownerConfirm) { sent.push(command.ownerConfirm.input.personIds); return Promise.resolve({ok: false, status: 500, json: async () => ({})}); } return slowFetch(path, init); };
  const options = {fetch: watched, reload: async () => {}};
  const first = api.adminPersonMergeMount(host, person, options);
  held.length = 0;
  const slow = first.offer(TMDB);
  await until(() => held.length);
  const current = remount ? api.adminPersonMergeMount(host, person, options) : first;
  await current.offer(THIRD);
  assert.equal(current.state.phase, 'preview', 'the later pair has its own answer');
  const shownNow = html;
  held[0]();
  await slow;
  assert.equal(html, shownNow, 'a late answer paints nothing (remount: ' + remount + ')');
  assert.deepEqual([...current.state.input.personIds].sort(), [LB, THIRD].sort());
  await current.click({target: {closest: () => ({getAttribute: name => (name === 'data-merge-act' ? 'confirm' : null)})}});
  assert.deepEqual(sent.map(ids => [...ids].sort()), [[LB, THIRD].sort()], 'the confirmation carries the pair on screen');
}

// A preview whose input is not the pair on screen is neither shown nor confirmable.
{
  const mixed = await mount(LB, {initial: {phase: 'preview', sides: [{id: LB}, {id: THIRD}], input: {action: 'merge', personIds: [LB, TMDB]}, preview: {action: 'merge', digest: 'x', effects: {}}}});
  mixed.merge.paint();
  assert.doesNotMatch(mixed.html(), /data-merge-act="confirm"/);
}

// A pair chosen on a card that could not be read does not wait for a later visit of that card.
{
  const page = fs.readFileSync('public/admin.js', 'utf8');
  const offer = page.match(/function adminOfferMerge\([^)]*\) \{[\s\S]*?\n\}/)[0];
  const box = vm.createContext({Promise, document: {activeElement: null, querySelector: () => null}});
  vm.runInContext("let adminMergeShown=null,adminMergeShownId='',adminMergeWanted=null;function adminState(){return {id:''}}function adminWrite(){}function adminClearCard(){}function adminRender(){return Promise.resolve()}\n" + offer + '\nglobalThis.run=()=>adminOfferMerge("a","b");globalThis.wanted=()=>adminMergeWanted;', box);
  const pending = box.run();
  assert.ok(box.wanted());
  await pending;
  assert.equal(box.wanted(), null);
}
// ---- AIR-1119: «Это разные люди» ----
const post = async (body, headers = {}) => {
  const answer = await fetch('/api/admin/people/duplicates', {method: 'POST', headers: {'Content-Type': 'application/json', 'X-IPTV-Admin-Action': 'person_name_review', ...headers}, body: JSON.stringify(body)});
  return {status: answer.status, body: await answer.json()};
};
const stored = () => rows(file, 'SELECT person_low,person_high FROM person_duplicate_dismissal').map(row => [row.person_low, row.person_high]);
const lists = async () => { const {body} = await get(); return [body.pairs, body.dismissed]; };
assert.deepEqual(await lists(), [[[LB2, TMDB2], [LB, TMDB]], []]);
const identity = () => JSON.stringify(['person', 'person_record', 'person_redirect', 'person_merge', 'person_record_external_id'].map(table => rows(file, 'SELECT * FROM ' + table)));
const identityBefore = identity();
// The same owner checks as the other Person writes, and a closed body.
for (const [body, headers, status] of [
  [{action: 'dismiss', personIds: [LB, TMDB]}, {Origin: 'https://other.test'}, 403], [{action: 'dismiss', personIds: [LB, TMDB]}, {'X-IPTV-Admin-Action': 'x'}, 403],
  [{action: 'dismiss', personIds: [LB, TMDB]}, {'Content-Type': 'text/plain'}, 400], [{action: 'other', personIds: [LB, TMDB]}, {}, 400], [{action: 'dismiss', personIds: [LB, LB]}, {}, 400],
  [{action: 'dismiss', personIds: [LB]}, {}, 400], [{action: 'dismiss', personIds: [LB, TMDB], x: 1}, {}, 400], [{action: 'dismiss', personIds: [LB, 'person:actor/nobody']}, {}, 409],
]) assert.equal((await post(body, headers)).status, status, JSON.stringify([body, headers]));
assert.deepEqual(stored(), []);
// Either order, twice: one row. The pair leaves the offer and is still listed for taking back, also after a new published run.
for (const ids of [[TMDB, LB], [LB, TMDB]]) assert.equal((await post({action: 'dismiss', personIds: ids})).status, 200);
assert.deepEqual(stored(), [[LB, TMDB].sort()]);
assert.deepEqual(await lists(), [[[LB2, TMDB2]], [[LB, TMDB]]]);
exec(file, "UPDATE published_epg_authority SET generation=generation+1 WHERE id=1;");
assert.deepEqual(await lists(), [[[LB2, TMDB2]], [[LB, TMDB]]]);
assert.equal(identity(), identityBefore, 'a queue preference changes no identity fact');
// A side that a later merge retired into the one on screen keeps its pair, and «Вернуть» removes that row.
const OLD = 'person:actor/old-john';
exec(file, `DELETE FROM person_duplicate_dismissal; INSERT INTO person_redirect (from_id,to_person_id,at) VALUES ('${OLD}','${TMDB}','2026-01-01T00:00:00.000Z'); INSERT INTO person_duplicate_dismissal VALUES ('${LB}','${OLD}','2026-01-01T00:00:00.000Z');`);
assert.deepEqual(await lists(), [[[LB2, TMDB2]], [[LB, TMDB]]]);
for (let again = 0; again < 2; again += 1) assert.equal((await post({action: 'restore', personIds: [TMDB, LB]})).status, 200);
assert.deepEqual(stored(), []);
exec(file, `DELETE FROM person_redirect WHERE from_id='${OLD}';`);
assert.deepEqual(await lists(), [[[LB2, TMDB2], [LB, TMDB]], []]);

// The comparison of the card: «Это разные люди» beside «Объединить», one press, «Вернуть» on the list.
const at = (name, value) => api.adminDuplicatesClick({target: {closest: selector => (selector === name ? {getAttribute: () => value} : null)}});
const KEY = [LB, TMDB].sort().join(' ');
await press('[data-duplicates-restart]');
assert.doesNotMatch(listHost.innerHTML, /Это разные люди|data-different=/, 'nothing about it on the list line');
let left = 0;
const options = {different: api.adminDuplicatesDismiss, removed: async () => { left += 1; }};
let repaints = 0;
const compare = await mount(LB, {...options, touched: () => repaints, onPaint: () => { repaints += 1; }});
await compare.merge.offer(TMDB);
assert.match(compare.html(), /First Film[\s\S]*Second Film[\s\S]*>Объединить<\/button><button[^>]*data-merge-act="different">Это разные люди</);
assert.deepEqual(stored(), []);
const computed = duplicateReads();
await compare.press({'data-merge-act': 'different'});
assert.equal(stored().length, 1, 'one press');
assert.equal(left, 1, 'the card is left');
assert.equal(compare.merge.state.phase, 'idle');
assert.match(listHost.innerHTML, /Разные люди: John Doe[\s\S]*Вернуть[\s\S]*Отмеченные как разные люди: 1/);
assert.doesNotMatch(listHost.innerHTML, /data-duplicate="person:actor\/john-doe"/);
assert.equal(duplicateReads(), computed, 'the pairs are not computed again');
await at('[data-different-restore]', KEY);
assert.deepEqual(stored(), []);
assert.match(listHost.innerHTML, /data-duplicate="person:actor\/john-doe"/);
assert.doesNotMatch(listHost.innerHTML, /Отмеченные|Разные люди:/);
// A removed pair whose names are not read is still listed and can be taken back.
assert.equal((await post({action: 'dismiss', personIds: [LB, TMDB]})).status, 200);
api.adminDuplicates.people = new Map();
api.adminDuplicates.deps.fetch = (path, init = {}) => (String(path).includes('/person-id/') ? Promise.resolve({ok: false, status: 503, json: async () => ({})}) : fetch(path, init));
await press('[data-duplicates-restart]');
await press('[data-different-list]');
assert.match(listHost.innerHTML, /Имена не прочитаны<\/span><button[^>]*data-different-restore/);
api.adminDuplicates.deps.fetch = fetch;
await at('[data-different-restore]', KEY);
await press('[data-different-list]');
assert.deepEqual(stored(), []);
// The answer arrives after the owner has left the card and the list was asked again: the pair still leaves the list and is named.
await press('[data-duplicates-restart]');
let release;
api.adminDuplicates.deps.fetch = (path, init = {}) => (init.method === 'POST' ? new Promise(resolve => { release = () => resolve(fetch(path, init)); }) : fetch(path, init));
let touched = 0;
const host = {addEventListener() {}, removeEventListener() {}, querySelector: selector => (selector === '[data-merge-editor]' ? {set outerHTML(value) {}} : null)};
const gone = api.adminPersonMergeMount(host, await card(LB), {fetch, reload: async () => {}, touched: () => touched, ...options});
await gone.offer(TMDB);
left = 0;
const flying = gone.click({target: {closest: () => ({getAttribute: name => (name === 'data-merge-act' ? 'different' : null)})}});
await until(() => release);
touched += 1;
api.adminPersonMergeMount(host, await card(LB), {fetch, reload: async () => {}});
await press('[data-duplicates-restart]');
release();
await flying;
assert.equal(left, 0, 'the owner is elsewhere: nothing moves');
assert.doesNotMatch(listHost.innerHTML, /data-duplicate="person:actor\/john-doe"/);
assert.match(listHost.innerHTML, /Разные люди: John Doe[\s\S]*Вернуть/);
api.adminDuplicates.deps.fetch = fetch;
await at('[data-different-restore]', KEY);
// A failed write keeps the comparison and says so.
const failing = await mount(LB, {different: api.adminDuplicatesDismiss});
await failing.merge.offer(TMDB);
api.adminDuplicates.deps.fetch = (path, init = {}) => (init.method === 'POST' ? Promise.resolve({ok: false, status: 503, json: async () => ({error: 'storage_unavailable'})}) : fetch(path, init));
await failing.press({'data-merge-act': 'different'});
assert.match(failing.html(), /Не получилось\. Нажмите ещё раз\.[\s\S]*data-merge-act="different"/);
assert.deepEqual(stored(), []);
api.adminDuplicates.deps.fetch = fetch;
// Unread names are not «no duplicates».
api.adminDuplicates.people = new Map();
api.adminDuplicates.deps.fetch = (path, init = {}) => (String(path).includes('/person-id/') ? Promise.resolve({ok: false, status: 503, json: async () => ({})}) : fetch(path, init));
await press('[data-duplicates-restart]');
assert.match(listHost.innerHTML, /Имена не прочитаны/);
assert.doesNotMatch(listHost.innerHTML, /дублей нет/);
api.adminDuplicates.deps.fetch = fetch;
// A refresh goes back to one page of names, and the names are read two at a time.
{
  let flying = 0, most = 0, reads = 0;
  api.adminDuplicates.deps.fetch = async path => {
    const url = new URL(String(path), 'https://admin.test');
    if (url.pathname === '/api/admin/people/duplicates') return {ok: true, status: 200, json: async () => ({pairs: Array.from({length: 12}, (_, i) => ['person:l' + i, 'person:r' + i]), dismissed: []})};
    reads += 1;
    flying += 1;
    most = Math.max(most, flying);
    await new Promise(done => setTimeout(done, 2));
    flying -= 1;
    return {ok: false, status: 503, json: async () => ({})};
  };
  api.adminDuplicates.shown = 10;
  api.adminDuplicates.status = 'ready';
  await api.adminDuplicatesRefresh();
  assert.equal(reads, 10, 'one page of pairs');
  assert.equal(most, 2);
}

// A legacy record id holds the spaces of the name (`person:director/Joe Russo`): its card is read, so its pair is shown (the whole block read «Имена не прочитаны» when the pairs on screen were all of such ids).
{
  const SPACED = 'person:director/Joe Russo', KEYED = 'person:tmdb_director/19272';
  for (const id of [SPACED, KEYED]) exec(file, `INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('${id}','${id.slice(7)}',1,'2026-01-01T00:00:00.000Z'); INSERT INTO person_record (record_id,person_id,source,created_at,updated_at) VALUES ('${id}','${id}','letterboxd','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z');`);
  const spaced = await fetch('/api/admin/person-id/' + encodeURIComponent(SPACED));
  assert.equal(spaced.status, 200, 'the card of a Person with a space in its id');
  api.adminDuplicates.people = new Map();
  api.adminDuplicates.status = 'ready';
  api.adminDuplicates.shown = 5;
  api.adminDuplicates.deps.fetch = (path, init) => (String(path) === '/api/admin/people/duplicates' ? Promise.resolve({ok: true, status: 200, json: async () => ({pairs: [[SPACED, KEYED]], dismissed: []})}) : fetch(path, init));
  await api.adminDuplicatesRefresh();
  assert.match(listHost.innerHTML, /data-duplicate="person:director\/Joe Russo"/);
  assert.doesNotMatch(listHost.innerHTML, /Имена не прочитаны/);
  api.adminDuplicates.deps.fetch = fetch;
  // «Это разные люди», «Вернуть» and the merge ledger of the card accept the same ids.
  assert.equal((await post({action: 'dismiss', personIds: [SPACED, KEYED]})).status, 200);
  assert.deepEqual(stored(), [[SPACED, KEYED].sort()]);
  assert.equal((await post({action: 'restore', personIds: [KEYED, SPACED]})).status, 200);
  assert.deepEqual(stored(), []);
  const ledger = await fetch('/api/admin/people/' + encodeURIComponent(SPACED) + '/name-review', {method: 'POST', headers: {'Content-Type': 'application/json', 'X-IPTV-Admin-Action': 'person_name_review'}, body: JSON.stringify({personId: SPACED, ownerLedger: true})});
  assert.equal(ledger.status, 200, 'the merge ledger of a Person with a space in its id');
  assert.equal((await ledger.json()).ok, true);
}

console.log('admin person duplicates OK');
