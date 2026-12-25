// AIR-1113 (ADR 0296 decision 5): «Возможные дубли» of «Люди». The GET of the BUILT Worker over the real migration chain: which pairs are offered, nothing written, what it reads; a merge and its undo through the real
// Admin client and write route; the list of the page over a string-backed host. Offline only.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {duplicatesWorld, adminHarness, LB, TMDB, LB2, TMDB2} from './support/person-duplicates-fixture.mjs';
import {exec, rows, rev} from './support/person-search-fixture.mjs';

const file = await duplicatesWorld();
const {fetch, access} = adminHarness(file);
const get = async () => { const answer = await fetch('/api/admin/people/duplicates'); return {status: answer.status, body: await answer.json()}; };

const first = await get();
assert.equal(first.status, 200, JSON.stringify(first.body));
assert.equal(first.body.contract, 'admin-person-duplicates/1');
assert.equal(first.body.runId, 'run1');
assert.deepEqual(first.body.pairs, [[LB2, TMDB2], [LB, TMDB]], 'namesakes of the programme; two TMDB keys are never offered; a Person outside the programme is not listed');
assert.equal(access.seen.written, 0);
assert.ok(access.seen.statements.every(text => /^\s*(SELECT|WITH)\b/i.test(text)), 'the read writes nothing');
console.log('duplicates read: statements ' + access.seen.statements.length + ', rows read ' + access.stats.read);

// An index that is not open is not "no duplicates".
exec(file, "UPDATE person_search_state SET state='closed';");
const closed = await get();
assert.deepEqual([closed.body.pairs, closed.body.unavailable], [[], 'person_search_index_unbuilt']);
exec(file, "UPDATE person_search_state SET state='open';");

// Merge and undo through the real client of the Admin page and the real write route.
const sources = ['client', 'person-name-client', 'person-client', 'person-owner-client', 'person-view', 'person-merge-view', 'person-merge-client', 'person-duplicates'].map(f => fs.readFileSync('src/admin/' + f + '.js', 'utf8')).join('\n');
const escapeSource = fs.readFileSync('public/admin.js', 'utf8').match(/function adminEscape\(value\) \{[\s\S]*?\n\}/)[0];
const ctx = vm.createContext({console, URL, URLSearchParams, Promise, JSON, Object, Array, Number, String, Map, Set, Intl, Date, encodeURIComponent, setTimeout, clearTimeout, AbortController});
vm.runInContext(escapeSource + '\n' + sources + '\nglobalThis.api={adminPersonMergeMount,adminPersonDetailView,adminDuplicates,adminDuplicatesBind,adminDuplicatesSync,adminDuplicatesClick};', ctx);
const api = ctx.api;
const settle = () => new Promise(resolve => setTimeout(resolve, 300));
const until = async done => { for (let i = 0; i < 500 && !done(); i += 1) await new Promise(resolve => setTimeout(resolve, 20)); };

const opened = [];
const listHost = {innerHTML: '', hidden: true, addEventListener() {}};
api.adminDuplicatesBind(listHost, (id, partner) => opened.push([id, partner]), {fetch});
const duplicateReads = () => access.seen.statements.filter(text => text.includes('person_search_term')).length;
const press = name => api.adminDuplicatesClick({target: {closest: selector => (selector === name ? {} : null)}});
const unopened = duplicateReads();
api.adminDuplicatesSync({view: 'people', q: ''});
await settle();
assert.match(listHost.innerHTML, /Показать возможные дубли/);
assert.equal(duplicateReads(), unopened, 'nothing is computed until the block is opened');
await press('[data-duplicates-open]');
assert.equal(listHost.hidden, false);
assert.match(listHost.innerHTML, /Возможные дубли/);
assert.match(listHost.innerHTML, /<span class="pl-name">John Doe<\/span><span class="pl-role">актёр<\/span>/, 'one name when both are the same');
assert.match(listHost.innerHTML, /<span class="pl-name">Джейн Роу · Jane Roe<\/span>/, 'both names when they differ');
await api.adminDuplicatesClick({target: {closest: selector => (selector === '[data-duplicate]' ? {getAttribute: name => ({'data-duplicate': LB, 'data-duplicate-partner': TMDB})[name]} : null)}});
assert.deepEqual(opened, [[LB, TMDB]]);

const card = async id => api.adminPersonDetailView({ok: true, body: await (await fetch('/api/admin/person-id/' + encodeURIComponent(id))).json()}).person;
const mount = async (id, deps = {}) => {
  let html = '<start>';
  const host = {addEventListener() {}, querySelector: selector => (selector === '[data-merge-editor]' ? {set outerHTML(value) { html = String(value); }} : null)};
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
console.log('admin person duplicates OK');
