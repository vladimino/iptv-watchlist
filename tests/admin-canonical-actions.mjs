import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// Existing owner actions against canonical navigation (AIR-936). The canonical Film (`film:m1`) and the snapshot review record (`film:heatlid`, stored id `heatlid`) are distinct ids.
// The title command keeps its snapshot subject; its readback is correlated by the verified canonical navigation identity (canonical, legacy typed and redirected URLs), never by another Film;
// the metadata section is bound to the proven canonical Film. Real page script, real Admin routes over the real schema, no production write (nothing is posted here).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {sqlite, file, T, env, adminContext} from './support/admin-canonical-fixture.mjs';

sqlite(file, "INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:old','film:m1','" + T + "')");
// the review projection the Worker bundle provides next to the Admin read module
for (const domain of ['src/domain/film-person.js', 'src/domain/film-title-review.js']) vm.runInContext(fs.readFileSync(domain, 'utf8'), adminContext);
const route = vm.runInContext('adminReadRoute', adminContext);
const read = fs => fs;
const client = ['src/admin/client.js', 'src/admin/film-title-client.js', 'src/admin/film-metadata-client.js', 'src/admin/person-client.js', 'src/admin/person-view.js'].map(f => fs.readFileSync(f, 'utf8')).join('\n');
const page = fs.readFileSync('public/return-home.js', 'utf8') + '\n' + fs.readFileSync('public/admin.js', 'utf8').replace(/\nstartAdmin\(\);\s*$/, '\n');

const loose = () => new Proxy(function () {}, {get: (t, key) => (key === 'hidden' || key === 'disabled' ? false : key === 'classList' ? {add() {}, remove() {}, toggle() {}, contains: () => false} : key === 'style' ? {} : key === 'dataset' ? {} : key === 'textContent' || key === 'value' || key === 'innerHTML' ? '' : () => null), set: () => true, apply: () => null});
let detailHtml = '';
const host = {get innerHTML() { return detailHtml; }, set innerHTML(v) { detailHtml = String(v); }, querySelector: () => null, querySelectorAll: () => [], addEventListener() {}};
const nodes = new Map();
const overrides = new Map();
const location = {href: ''};
const document = {
  title: '', documentElement: {classList: {toggle() {}}},
  querySelector(selector) {
    if (overrides.has(selector)) return overrides.get(selector);
    if (selector === '#admin-detail-body') return host;
    if (selector === '#admin-search') return {value: '', focus() {}, addEventListener() {}};
    if (!nodes.has(selector)) nodes.set(selector, loose());
    return nodes.get(selector);
  },
  querySelectorAll: () => [], addEventListener() {},
};
const history = {replaceState(_s, _t, url) { location.href = new URL(url, location.href).href; }, pushState(_s, _t, url) { location.href = new URL(url, location.href).href; }};
const fetchImpl = async input => {
  const url = new URL(String(input), 'https://admin.test');
  if (/\/api\/admin\/(film-search|film-id\/)/.test(url.pathname)) { const r = await route(new Request(url), env, url); return new Response(await r.text(), {status: r.status}); }
  return new Response(JSON.stringify({error: 'programme_unavailable'}), {status: 503});
};
const window = {location, history, addEventListener() {}, matchMedia: null};
Object.defineProperty(location, 'search', {get: () => new URL(location.href).search});
const context = vm.createContext({window, document, history, location, URL, URLSearchParams, Promise, JSON, Object, Array, Number, String, Map, Set, console, fetch: fetchImpl, AbortController, setTimeout, clearTimeout, requestAnimationFrame: fn => fn(), Response, crypto: {randomUUID: () => 'req-1'}});
vm.runInContext(client + '\n' + page, context);
const call = (name, ...args) => vm.runInContext(name, context)(...args);
const open = async id => {
  location.href = 'https://admin.test/admin?search=canonical&q=x&kind=film&id=' + encodeURIComponent(id);
  detailHtml = '';
  return call('adminRender');
};
const attrs = (html, tag) => {
  const open = new RegExp('<' + tag + '(?=[\\s>])[^>]*>').exec(html);
  if (!open) console.log(html.slice(0, 600));
  assert.ok(open, 'the card has a ' + tag);
  const out = {};
  for (const m of open[0].matchAll(/data-([\w-]+)="([^"]*)"/g)) out[m[1].replace(/-(\w)/g, (_, c) => c.toUpperCase())] = m[2];
  return out;
};

// 1. the rendered card for the canonical, the legacy typed and the redirected URL: command subject unchanged, canonical navigation identity and metadata target distinct and proven
const views = {};
for (const id of ['film:m1', 'tmdb_949', 'film:old']) {
  const view = await open(id);
  views[id] = view;
  assert.equal(view.mode, 'ready', id);
  if (!view.entity) console.log(JSON.stringify(view.canonicalDetail && view.canonicalDetail.review), JSON.stringify(view.partial));
  assert.equal(view.entity.id, 'film:heatlid', 'the snapshot record has its own id');
  const form = attrs(detailHtml, 'form data-title-review');
  assert.equal(form.filmId, 'film:heatlid', id + ': the title command keeps its snapshot subject');
  assert.equal(form.storedId, 'heatlid');
  assert.equal(form.canonicalId, 'film:m1', id + ': the verified canonical Film is tracked separately');
  assert.equal(form.navIds.split(' ').includes(id), true, id + ': the URL id the card was opened by is a recognised navigation id');
  assert.equal(form.navIds.split(' ').includes('film:m1'), true);
  const meta = attrs(detailHtml, 'details class="admin-meta"');
  assert.equal(meta.filmId, 'film:m1', id + ': metadata is bound to the proven canonical Film, not the snapshot record id');
}
assert.equal(views['film:old'].canonicalDetail.verdict, 'redirected');
assert.equal(attrs((await open('film:old'), detailHtml), 'form data-title-review').navIds.includes('film:old'), true, 'the redirect lineage is a navigation id');
// the snapshot page (no canonical detail) is unchanged
assert.match(call('adminFilmMetadataSection', {id: 'film:heatlid', preferred: 'x'}), /data-film-id="film:heatlid"/);
assert.match(call('adminFilmMetadataSection', {id: 'film:heatlid', preferred: 'x'}, 'film:m1'), /data-film-id="film:m1"/);

// 2. readback correlation
const formFor = html => {
  const dataset = attrs(html, 'form data-title-review');
  const result = {textContent: '', focus() {}};
  return {dataset: {...dataset}, querySelector: sel => (sel === '[data-title-result]' ? result : null), result};
};
const kept = (extra = {}) => ({filmId: 'film:heatlid', requestId: 'req-1', mode: 'manual', value: 'Жара (1995)', effect: 'promote', expectedVersion: '1', ...extra});
const card = form => overrides.set('#admin-detail', {hidden: false, querySelector: sel => (sel === '[data-title-review]' ? form : null)});
const spy = () => { const log = []; vm.runInContext('adminRestoreTitleAttempt=(f,k)=>{__restored.push(k.requestId);}', Object.assign(context, {__restored: log})); return log; };
const landedView = (base, version = 'v2') => ({...base, entity: {...base.entity, preferred: 'Жара (1995)', titleReview: {...base.entity.titleReview, reviews: [{requestId: 'req-1', effect: 'promoted', version: {after: version}}]}}});

for (const id of ['film:m1', 'tmdb_949', 'film:old']) {
  const view = await open(id);
  const form = formFor(detailHtml);
  card(form);
  // unknown outcome, not yet landed: the card recognises its own command and keeps it retryable, nothing is claimed
  call('adminTitleHold', 'heatlid', kept());
  assert.ok(call('adminTitleSurface', kept()), id + ': the canonical card recognises its own command');
  let restored = spy();
  call('adminFinishUnknownTitle', kept(), view);
  assert.deepEqual(JSON.parse(JSON.stringify(restored)), ['req-1'], id + ': an unlanded command stays retryable');
  assert.equal(vm.runInContext('adminTitlePending', context) !== null, true, id + ': and stays pending');
  // success: the readback proves the command in this very card
  call('adminTitleHold', 'heatlid', kept());
  call('adminFinishUnknownTitle', kept(), landedView(view));
  assert.match(form.result.textContent, /Название записано/, id + ': the landed command is reported on its own card');
  assert.equal(vm.runInContext('adminTitlePending', context), null, id + ': and released');
  // a readback of another canonical Film never paints this card
  call('adminTitleHold', 'heatlid', kept());
  const other = landedView({...view, canonicalDetail: {...view.canonicalDetail, filmId: 'film:other'}});
  form.result.textContent = '';
  restored = spy();
  call('adminFinishUnknownTitle', kept(), other);
  assert.equal(form.result.textContent, '', id + ': another canonical Film paints nothing');
  assert.equal(restored.length, 0);
  assert.notEqual(vm.runInContext('adminTitlePending', context), null, id + ': the command waits for its own card');
  // overlay refusal: no review record, so nothing can have landed; no success is ever shown and the command stays pending
  form.result.textContent = '';
  restored = spy();
  call('adminFinishUnknownTitle', kept(), {...view, entity: null, canonicalDetail: {...view.canonicalDetail, review: {state: 'unavailable', reason: 'stale_pin'}}});
  assert.doesNotMatch(form.result.textContent, /Название записано/);
  assert.notEqual(vm.runInContext('adminTitlePending', context), null);
  call('adminTitleDrop');
  // navigation away to another Film or record: the command is not recognised and nothing is painted
  call('adminTitleHold', 'heatlid', kept());
  location.href = 'https://admin.test/admin?search=canonical&q=x&kind=film&id=' + encodeURIComponent('film:n1');
  assert.equal(call('adminTitleSurface', kept()), null, id + ': another URL does not recognise the command');
  location.href = 'https://admin.test/admin?search=canonical&q=x&kind=film&id=' + encodeURIComponent('film:heatlid-other');
  assert.equal(call('adminTitleSurface', kept()), null);
  call('adminTitleDrop');
}
// a card of another snapshot record never recognises the command, even on the right URL
{
  const view = await open('film:m1');
  const form = formFor(detailHtml);
  form.dataset.storedId = 'someone-else';
  card(form);
  call('adminTitleHold', 'heatlid', kept());
  assert.equal(call('adminTitleSurface', kept()), null);
  call('adminTitleDrop');
}
console.log('admin-canonical-actions: ok');
