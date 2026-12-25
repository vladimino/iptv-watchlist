// The film-title form on /admin. A 503 readback_failed can follow a put that already landed, so the
// page must not say the title is unchanged and must keep the requestId for a replay. A reread that
// already shows the submitted title says it is stored.
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';

const page = fs.readFileSync('public/return-home.js', 'utf8') + '\n' + fs.readFileSync('public/admin.js', 'utf8').replace(/\nstartAdmin\(\);\s*$/, '\n');
assert.match(page, /readback_failed/);
assert.match(page, /adminFinishUnknownTitle/);

function element(name) {
  const node = {
    name,
    children: [],
    attrs: {},
    dataset: {},
    value: '',
    checked: false,
    disabled: false,
    textContent: '',
    type: '',
    parent: null,
    setAttribute(key, value) { this.attrs[key] = value; },
    getAttribute(key) { return this.attrs[key] ?? null; },
    hasAttribute(key) { return Object.prototype.hasOwnProperty.call(this.attrs, key); },
    append(child) { child.parent = this; this.children.push(child); },
    focus() { document.activeElement = this; },
    addEventListener(type, fn) {
      const list = this.listeners.get(type) || [];
      list.push(fn);
      this.listeners.set(type, list);
    },
    listeners: new Map(),
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; },
    querySelectorAll(selector) {
      const matches = this.matches(selector) ? [this] : [];
      for (const child of this.children) matches.push(...child.querySelectorAll(selector));
      return matches;
    },
    matches(selector) {
      const checked = selector.match(/^input\[name="([^"]+)"\]:checked$/);
      if (checked) return this.name === 'input' && this.attrs.name === checked[1] && this.checked;
      const named = selector.match(/^(?:input)?\[name="([^"]+)"\]$/);
      if (named) return this.attrs.name === named[1] && (selector.startsWith('input') ? this.name === 'input' : true);
      const data = selector.match(/^\[data-([a-z-]+)\]$/);
      if (data) return Object.prototype.hasOwnProperty.call(this.attrs, 'data-' + data[1]);
      if (selector.startsWith('#')) return this.attrs.id === selector.slice(1);
      return false;
    },
  };
  return node;
}

// Enough of a DOM for the queue: the markup the page writes, attribute, tag, class and id selectors, and nodes that keep their identity.
function miniDom(tag, attrs = {}) {
  const node = {
    tag, attrs, children: [], parent: null, value: attrs.value || '', disabled: 'disabled' in attrs, hidden: false,
    getAttribute: key => attrs[key] ?? null,
    addEventListener() {},
    matches: selector => selector[0] === '[' ? selector.slice(1, -1) in attrs : selector[0] === '#' ? attrs.id === selector.slice(1) : selector[0] === '.' ? String(attrs.class).split(' ').includes(selector.slice(1)) : tag === selector,
    querySelectorAll: selector => node.children.filter(child => typeof child !== 'string').flatMap(child => [...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector)]),
    querySelector: selector => node.querySelectorAll(selector)[0] || null,
    remove() {node.parent.children.splice(node.parent.children.indexOf(node), 1);},
    insertAdjacentHTML(where, html) {
      const inside = where === 'afterbegin', target = inside ? node : node.parent;
      const at = inside ? 0 : target.children.indexOf(node) + 1;
      const holder = miniDom('div');
      holder.innerHTML = html;
      for (const child of holder.children) child.parent = target;
      target.children.splice(at, 0, ...holder.children);
    },
    get innerHTML() {return node.children.map(child => typeof child === 'string' ? child : `<${child.tag}${Object.entries(child.attrs).map(([key, value]) => ` ${key}="${value}"`).join('')}>${child.innerHTML}${['img', 'input'].includes(child.tag) ? '' : `</${child.tag}>`}`).join('');},
    set innerHTML(html) {
      node.children = [];
      let open = node;
      for (const [token, close, name, rest] of html.matchAll(/<(\/?)([a-z0-9]+)([^>]*)>|[^<]+/g)) {
        if (!name) open.children.push(token);
        else if (close) open = open.parent;
        else {
          const child = miniDom(name, Object.fromEntries([...rest.matchAll(/([a-z0-9-]+)(?:="([^"]*)")?/g)].map(match => [match[1], match[2] || ''])));
          child.parent = open;
          open.children.push(child);
          if (name !== 'img' && name !== 'input') open = child;
        }
      }
    },
    set textContent(text) {node.children = [String(text)];},
  };
  return node;
}

function field(name, attrs) {
  const node = element(name);
  Object.assign(node.attrs, attrs);
  return node;
}

const detail = element('section');
detail.attrs.id = 'admin-detail';
function buildForm(current = '') {
  const form = field('form', {'data-title-review': ''});
  Object.assign(form.dataset, {filmId: 'film:d5', storedId: 'd5', version: 'title-review:1:abc', current});
  const manual = field('input', {'data-title-manual': '', name: 'manual'});
  manual.value = current;
  const save = field('button', {'data-title-save': '', type: 'submit'});
  const alias = field('input', {'data-title-alias': '', name: 'alias'});
  const add = field('button', {'data-title-add': '', type: 'button'});
  const result = field('p', {'data-title-result': ''});
  for (const child of [manual, save, alias, add, result]) form.append(child);
  detail.children = [form];
  return {form, manual, save, alias, add, result};
}

const document = {
  activeElement: null,
  querySelector(selector) {
    if (selector === '#admin-detail') return detail;
    return detail.querySelector(selector);
  },
};
let saved = [];
let refreshView = {mode: 'ready', entity: {preferred: 'Словарный фильм'}};
let refreshes = 0;
let formAfterRefresh = null;
const context = vm.createContext({
  document, URL, URLSearchParams, Promise, Date, Intl, JSON, Object, Array, String, Number, Boolean, Map, Set, Error, RegExp, Math,
  crypto: {randomUUID: () => 'req-fixed'},
  setTimeout, clearTimeout,
  // AIR-635: the provenance panel has its own test (admin-film-metadata-page.mjs); here it renders nothing
  adminFilmMetadataSection: () => '', adminBindFilmMetadata: () => {}, adminPlaceTitleQueue: () => {},
  adminSaveFilmTitle: async (id, body) => {
    saved.push({id, body});
    if (typeof context.editOnSave === 'function') context.editOnSave();
    return context.nextResponse;
  },
});
vm.runInContext(page, context);
// The page read after a card save goes through the real adminShowDetail; only the drawing of the card is stood in.
context.onAdminTitleSaved = ids => {
  refreshes++;
  const real = {detail: context.adminDetail, place: context.adminPlaceCatalog};
  context.adminDetail = () => {
    if (formAfterRefresh) formAfterRefresh();
    else buildForm(refreshView.entity?.preferred || '');
    context.adminBindTitleReview(detail);
  };
  context.adminPlaceCatalog = () => {};
  context.adminShowDetail(refreshView.mode === 'ready' ? {...refreshView, entity: refreshView.entity || {}} : refreshView, {id: 'd5'}, ids);
  Object.assign(context, {adminDetail: real.detail, adminPlaceCatalog: real.place});
  return Promise.resolve(refreshView);
};

const posted = async () => {for (let i = 0; i < 3; i++) await new Promise(resolve => setTimeout(resolve, 0));};
function fire(form, type, target) {
  const event = {target, preventDefault() {}};
  for (const fn of form.listeners.get(type) || []) fn(event);
}
async function save(parts, value) {
  if (value !== undefined) {parts.manual.value = value; fire(parts.form, 'input', parts.manual);}
  fire(parts.form, 'submit', parts.form);
  await posted();
}
function reset(response, view = {mode: 'ready', entity: {preferred: 'Старое'}}) {
  saved = []; refreshes = 0; context.editOnSave = null; context.nextResponse = response; refreshView = view; context.adminTitleDrop();
}
const landed = value => ({mode: 'ready', entity: {preferred: value, titleReview: {reviews: [{requestId: 'req-fixed', effect: 'preferred_changed', to: {value}, version: {after: 'title-review:1:landed'}}]}}});
const unknown = {ok: false, status: 503, error: 'readback_failed', body: {reason: 'readback_failed'}};
const ok = {ok: true, status: 200, error: null, body: {ok: true, changed: true}};

// One field and «Сохранить»: one press posts one preferred title.
{
  reset(ok, landed('Хозяйское название'));
  const parts = buildForm();
  context.adminBindTitleReview(detail);
  assert.equal(parts.save.disabled, true, 'an empty field saves nothing');
  await save(parts);
  assert.equal(saved.length, 0);
  assert.equal(parts.result.textContent, 'Введите название по-русски.');
  await save(parts, '  Хозяйское   название ');
  assert.deepEqual(JSON.parse(JSON.stringify(saved[0].body)), {filmId: 'film:d5', requestId: 'req-fixed', mode: 'manual', value: 'Хозяйское название', expectedVersion: 'title-review:1:abc', effect: 'promote'});
  assert.equal(refreshes, 1);
  assert.equal(detail.querySelector('[data-title-result]').textContent, 'Название сохранено.');
}
{
  reset(ok);
  const parts = buildForm('Уже есть');
  context.adminBindTitleReview(detail);
  assert.equal(parts.save.disabled, true);
  await save(parts);
  assert.equal(saved.length, 0, 'the saved title is not written again');
}
// An unknown outcome keeps the same command: after a re-read, on another film and back, and on the next press.
{
  reset(unknown);
  const parts = buildForm();
  context.adminBindTitleReview(detail);
  await save(parts, 'Хозяйское название');
  assert.equal(refreshes, 1);
  let form = detail.querySelector('[data-title-review]');
  assert.match(form.querySelector('[data-title-result]').textContent, /Неизвестно, записалось ли название/);
  const other = buildForm();
  other.form.dataset.storedId = 'other';
  context.adminBindTitleReview(detail);
  assert.equal(other.form.dataset.requestId, undefined);
  const back = buildForm();
  back.form.dataset.version = 'title-review:1:moved';
  context.adminBindTitleReview(detail);
  assert.equal(back.manual.value, 'Хозяйское название');
  context.nextResponse = {ok: false, status: 0, error: 'network', body: null};
  await save(back);
  assert.deepEqual(saved[1].body, saved[0].body);
  assert.match(back.result.textContent, /Нет ответа от сервера/);
  await save(back, 'Другое название');
  assert.equal(saved[2].body.value, 'Другое название');
  assert.equal(saved[2].body.expectedVersion, 'title-review:1:moved', 'an edited field is a new command');
}
// Refusals are words, and drop the command.
for (const [error, status, words] of [['version_conflict', 409, /уже изменилось/], ['invalid_title', 400, /не подходит/], ['missing_film', 404, /нельзя/], ['writes_held', 503, /приостановлена/], ['forbidden', 403, /не изменено/]]) {
  reset({ok: false, status, error, body: {reason: error}});
  const parts = buildForm();
  context.adminBindTitleReview(detail);
  await save(parts, 'Название');
  assert.match(parts.result.textContent, words, error);
  assert.doesNotMatch(parts.result.textContent, /_/);
  assert.equal(context.adminTitleFrozen('d5', 'req-fixed'), null, error);
  assert.equal(refreshes, 0, error);
}
{
  reset({ok: true, status: 200, error: null, body: {ok: true, changed: false}});
  const parts = buildForm();
  context.adminBindTitleReview(detail);
  await save(parts, 'Название');
  assert.match(parts.result.textContent, /Новой записи нет/);
  assert.equal(refreshes, 0);
}
// The card holds one field and one button; the audit stays apart, and the Person card keeps its own form.
{
  const record = {storedId: 'd5', preferred: 'Аферистка', originalTitle: 'I Care a Lot', aliases: [], titleReview: {
    version: 'title-review:1:abc', filmId: 'film:d5', preferred: {value: 'Аферистка', status: 'reviewed', source: 'owner'},
    options: [{value: 'Мошенница', origin: 'alias', provenance: {source: 'dictionary'}}],
    reviews: [{from: {value: 'Мошенница'}, to: {value: 'Аферистка'}, at: '2026-11-01T11:00:00.000Z', basis: 'прокат'}, {effect: 'alias_added', to: {value: 'Кино'}, at: 'не дата'}]}};
  context.adminDetail({mode: 'ready', kind: 'film', id: 'd5', entity: record});
  const card = detail.innerHTML;
  assert.match(card, /Название по-русски <input [^>]*value="Аферистка"/);
  assert.equal((card.match(/data-title-save>Сохранить</g) || []).length, 1);
  assert.equal((card.match(/data-title-add>Добавить вариант</g) || []).length, 1);
  assert.doesNotMatch(card, /Сделать предпочтительным|type="radio"|name="basis"|Мошенница<\/span>/);
  assert.doesNotMatch(card, /film:d5<|>dictionary<|2026-11-01T|Invalid Date/);
  assert.match(card, /<summary>Журнал \(2\)<\/summary>/);
  assert.match(card, /Мошенница → Аферистка · 01\.11\.2026, 12:00 \(Мадрид\) · прокат/);
  assert.match(card, /добавлен вариант «Кино»/);
  const missing = context.adminTitleForm({...record, titleReview: {...record.titleReview, preferred: {value: 'I Care a Lot', status: 'missing'}}});
  assert.match(missing, /value=""/, 'the original title is never put into the Russian field');
  const person = context.adminAliases({aliases: [{value: 'Л. Норд', provenance: {source: 'dictionary'}}]}, 'person');
  assert.match(person, /<summary>Другие имена \(1\)<\/summary>/);
  assert.match(context.adminAliases({aliases: []}), /Других названий нет/);
}

// The queue «Нет названия по-русски» (AIR-1111).
{
  const client = fs.readFileSync('src/admin/film-title-client.js', 'utf8');
  const hostForm = {};
  const host = miniDom('section');
  host.hidden = true;
  let calls = [], posts = [], saves = [], reads = 0, answer, card, reply;
  const queue = vm.createContext({
    Map, Set, Promise, JSON, Math, Date, Array, String, encodeURIComponent, ADMIN_PAGE_LIMIT: 25, crypto: {randomUUID: () => 'req-' + (++reads)},
    document: {activeElement: null, querySelector: selector => selector === '#admin-title-queue' ? host : null},
    adminLive: {state: {view: 'films', q: ''}},
    adminEscape: value => String(value ?? '').replace(/</g, '&lt;'), adminUrl: state => '/admin/films?id=' + state.id, adminState: () => ({view: 'films', q: ''}),
    adminFilmCurrentTitle: review => review.preferred.status === 'missing' ? '' : review.preferred.value,
    adminTitleRequestId: () => 'queue-' + (++reads), adminTitleUnknown: context.adminTitleUnknown, adminTitleRefusalText: context.adminTitleRefusalText, ADMIN_TITLE_UNKNOWN_TEXT: 'Неизвестно, записалось ли название.',
    adminPlaceCatalog() {queue.adminPlaceTitleQueue(false);}, onAdminTitleSaved: async ids => {saves.push(ids);},
    adminCall: async (path, params) => {calls.push({path, params}); return path === '/films' ? answer(params) : card;},
    fetch: async (url, init) => {posts.push({url, body: JSON.parse(init.body)}); const result = reply(); if (!result) throw new Error('offline'); return result;},
    ADMIN_API: '/api/admin',
  });
  vm.runInContext(client, queue);
  const items = [{filmId: 'film:one', originalTitle: 'One', year: 2001}, {filmId: null, originalTitle: 'Unmapped'}];
  const page = body => ({ok: true, body});
  answer = () => page({items, nextCursor: null});
  card = page({verdict: {sections: {metadata: {poster: 'https://img.example/one.jpg'}}}, review: {state: 'member', item: {storedId: 'one', titleReview: {filmId: 'film:one', version: 'v1', preferred: {status: 'missing', value: 'One'}}}}});
  const render = async () => {await queue.adminRenderTitleQueue({view: 'films', q: ''}); await posted();};
  await render();
  assert.equal(calls[0].params.queue, 'localization-missing');
  assert.equal(host.hidden, false);
  assert.match(host.innerHTML, /Нет названия по-русски <small>1<\/small>/);
  assert.match(host.innerHTML, />One<\/a><span class="title-queue-year">2001</);
  assert.doesNotMatch(host.innerHTML, /Unmapped|localization|title-review/);
  const input = id => host.querySelectorAll('[data-title-row]').find(row => row.getAttribute('data-title-row') === id).querySelector('input');
  const type = value => {vm.runInContext('adminTitleQueue.drafts.set("film:one", ' + JSON.stringify(value) + ')', queue); input('film:one').value = value;};
  const press = () => vm.runInContext('adminTitleQueueSave("film:one")', queue);

  await press();
  assert.equal(posts.length, 0);
  assert.match(host.innerHTML, /Введите название по-русски/);

  type('Один');
  reply = () => null;
  await press();
  assert.match(host.innerHTML, /Нет ответа от сервера/);
  assert.equal(input('film:one').value, 'Один', 'the typed title stays');
  reply = () => ({ok: false, status: 409, json: async () => ({reason: 'version_conflict'})});
  await press();
  assert.deepEqual(posts[1].body, posts[0].body, 'the unknown command is sent again as it is');
  assert.match(host.innerHTML, /уже изменилось/);

  reply = () => ({ok: true, status: 200, json: async () => ({ok: true, changed: true})});
  answer = () => page({items: [], nextCursor: null});
  await Promise.all([press(), press()]);
  assert.equal(posts.length, 3, 'a second press while the first is in flight writes nothing');
  assert.equal(posts[2].url, '/api/admin/films/one/title-review');
  assert.deepEqual(posts[2].body, {filmId: 'film:one', requestId: posts[2].body.requestId, mode: 'manual', value: 'Один', expectedVersion: 'v1', effect: 'promote'});
  assert.notEqual(posts[2].body.requestId, posts[0].body.requestId);
  assert.doesNotMatch(host.innerHTML, />One</);
  assert.match(host.innerHTML, /Сохранено: «Один»/);
  assert.equal(JSON.stringify(saves), JSON.stringify([['film:one', 'film:one', 'one']]), 'the page is told which film was saved');

  // A save of one row never replaces another: its input is the same node, with its text, caret and selection.
  answer = () => page({items: [items[0], {filmId: 'film:two', originalTitle: 'Two'}], nextCursor: null});
  await render();
  const other = input('film:two');
  Object.assign(other, {value: 'Мат', selectionStart: 3, selectionEnd: 3});
  const kept = other.parent.parent;
  type('Один');
  answer = () => page({items: [{filmId: 'film:two', originalTitle: 'Two'}, {filmId: 'film:three', originalTitle: 'Three'}], nextCursor: null});
  await press();
  await render();
  assert.equal(input('film:two'), other);
  assert.equal(other.parent.parent, kept);
  assert.deepEqual([other.value, other.selectionStart, other.selectionEnd], ['Мат', 3, 3]);
  assert.deepEqual(host.querySelectorAll('[data-title-row]').map(row => row.getAttribute('data-title-row')), ['film:two', 'film:three']);
  answer = () => ({ok: false, error: 'network'});
  await render();
  assert.equal(input('film:two'), other, 'a failed read keeps the rows');
  assert.match(host.innerHTML, /Не удалось прочитать список/);
  posts.length = 3;

  // A title saved elsewhere is not overwritten from the queue.
  answer = () => page({items, nextCursor: null});
  card.body.review.item.titleReview.preferred = {status: 'reviewed', value: 'Другое'};
  await render();
  type('Один');
  await press();
  assert.equal(posts.length, 3);
  assert.match(host.innerHTML, /уже есть название «Другое»/);
  card.body.review = {state: 'not_in_snapshot'};
  await press();
  assert.match(host.innerHTML, /Сейчас изменить название этого фильма нельзя/);

  // Empty is not a failed read.
  answer = () => page({items: [], nextCursor: null});
  await render();
  assert.match(host.innerHTML, /У всех фильмов программы есть название по-русски/);
  for (const failed of [{ok: false, error: 'network'}, page({items: [], nextCursor: null, unavailable: {reason: 'owner_review_unavailable'}})]) {
    answer = () => failed;
    await render();
    assert.match(host.innerHTML, /Не удалось прочитать список/);
    assert.doesNotMatch(host.innerHTML, /У всех фильмов|owner_review/);
  }
  answer = params => page(params.cursor ? {items: [], nextCursor: null} : {items: [], nextCursor: 'next'});
  calls = [];
  await render();
  assert.equal(calls.filter(call => call.path === '/films').length, 2, 'an empty page with a cursor is walked');
  queue.adminLive.state = {view: 'films', q: 'one'};
  await queue.adminRenderTitleQueue(queue.adminLive.state);
  assert.equal(host.hidden, true, 'a search hides the queue');
}

// «Добавить вариант» sends the second field as an alias; the title field and the preferred title are not touched.
{
  context.adminTitleDrop();
  saved = [];
  context.nextResponse = {ok: false, status: 0, error: 'network', body: null};
  const parts = buildForm('Основное');
  context.adminBindTitleReview(detail);
  assert.equal(parts.add.disabled, true);
  parts.alias.value = 'Второе  название';
  for (const fn of parts.form.listeners.get('input')) fn({target: parts.alias});
  assert.equal(parts.add.disabled, false);
  const press = async () => {for (const fn of parts.add.listeners.get('click')) fn({}); await new Promise(resolve => setTimeout(resolve, 0));};
  await press();
  await press();
  assert.deepEqual([saved[0].body.effect, saved[0].body.mode, saved[0].body.value], ['add_alias', 'manual', 'Второе название']);
  assert.deepEqual(saved[1].body, saved[0].body, 'an unknown variant is resent as it is');
  context.nextResponse = {ok: true, status: 200, body: {ok: true, changed: false, reason: 'duplicate_alias'}};
  await press();
  assert.equal(parts.result.textContent, 'Такой вариант уже есть. Новой записи нет.');
  assert.equal(parts.manual.value, 'Основное');
  context.adminTitleDrop();
}

// A card save redraws the card: the field that was not sent keeps its text, in both directions, and so does text typed while the request is in flight.
{
  const card = () => {
    const form = detail.querySelector('[data-title-review]');
    return {form, manual: form.querySelector('[data-title-manual]'), alias: form.querySelector('[data-title-alias]'), add: form.querySelector('[data-title-add]'), result: form.querySelector('[data-title-result]')};
  };
  const type = (parts, input, value) => {input.value = value; fire(parts.form, 'input', input);};
  const added = value => ({mode: 'ready', entity: {preferred: 'Старое', aliases: [{value}], titleReview: {reviews: [{requestId: 'req-fixed', effect: 'alias_added', to: {value}, version: {after: 'v2'}}]}}});
  const ok = {ok: true, status: 200, error: null, body: {ok: true, changed: true}};

  reset(ok, added('Вариант'));
  let parts = buildForm('Старое');
  context.adminBindTitleReview(detail);
  type(parts, parts.manual, 'Набираю имя');
  type(parts, parts.alias, 'Вариант');
  for (const fn of parts.add.listeners.get('click')) fn({});
  await posted();
  assert.deepEqual([card().manual.value, card().alias.value, card().result.textContent], ['Набираю имя', '', 'Вариант добавлен.']);

  reset(ok, landed('Новое'));
  parts = buildForm('Старое');
  context.adminBindTitleReview(detail);
  type(parts, parts.alias, 'Набираю вариант');
  await save(parts, 'Новое');
  assert.deepEqual([card().manual.value, card().alias.value, card().result.textContent], ['Новое', 'Набираю вариант', 'Название сохранено.']);

  reset(ok, added('Вариант'));
  parts = buildForm('Старое');
  context.adminBindTitleReview(detail);
  context.editOnSave = () => {type(parts, parts.alias, 'Следующий'); type(parts, parts.manual, 'Во время записи');};
  type(parts, parts.alias, 'Вариант');
  for (const fn of parts.add.listeners.get('click')) fn({});
  await posted();
  assert.deepEqual([card().manual.value, card().alias.value, card().result.textContent], ['Во время записи', 'Следующий', 'Вариант добавлен.']);

  // An unknown outcome does not put the sent text back over a newer one, and the old command is not repeated.
  reset({ok: false, status: 503, error: 'readback_failed', body: null}, {mode: 'ready', entity: {preferred: 'Старое'}});
  parts = buildForm('Старое');
  context.adminBindTitleReview(detail);
  context.editOnSave = () => type(parts, parts.manual, 'Передумал');
  await save(parts, 'Первое');
  assert.equal(card().manual.value, 'Передумал');
  context.editOnSave = null;
  context.adminTitleDrop();
}

// After a queue save the page is read again. The open card is redrawn only when that cannot cost typed text.
{
  let draws = 0, placed = 0, form, redraw;
  const real = {detail: context.adminDetail, place: context.adminPlaceCatalog, query: document.querySelector};
  const card = (storedId, filmId, value) => {
    const input = {value, selectionStart: 2, selectionEnd: 4, selectionDirection: 'forward', focus() {document.activeElement = this;}, setSelectionRange(start, end) {this.selectionStart = start; this.selectionEnd = end;}};
    const save = {disabled: false, setAttribute() {}, removeAttribute() {}};
    return {input, dataset: {storedId, filmId, current: 'Старое'}, querySelector: selector => selector === '[data-title-manual]' ? input : selector === '[data-title-save]' ? save : null};
  };
  const host = {querySelector: () => form};
  document.querySelector = selector => selector === '#admin-detail' ? host : real.query.call(document, selector);
  context.adminDetail = () => {draws++; if (redraw) form = redraw;};
  context.adminPlaceCatalog = () => {placed++;};
  const show = (stateId, saved) => context.adminShowDetail({mode: 'ready', entity: {}}, {id: stateId}, saved);

  form = card('c', 'film:c', 'Набра');
  show('film:c', ['film:b', 'film:b', 'b']);
  assert.deepEqual([draws, placed, form.input.value], [0, 1, 'Набра'], 'another film\'s card is not redrawn');
  form = card('b', 'film:b', 'Набра');
  redraw = card('b', 'film:b', 'Новое');
  document.activeElement = form.input;
  show('film:b', ['film:b', 'film:b', 'b']);
  assert.equal(draws, 1);
  assert.deepEqual([form.input.value, form.input.selectionStart, form.input.selectionEnd, document.activeElement === form.input], ['Набра', 2, 4, true], 'the saved film\'s card keeps its draft and caret');
  form = card('b', 'film:b', 'Старое');
  redraw = card('b', 'film:b', 'Новое');
  show('film:b', ['film:b']);
  assert.equal(form.input.value, 'Новое', 'an untouched card shows the new title');
  show('film:d', ['film:b']);
  assert.equal(draws, 3, 'a card not yet drawn for the address is drawn');
  show('film:b', undefined);
  assert.equal(draws, 4, 'an ordinary read is unchanged');
  Object.assign(context, {adminDetail: real.detail, adminPlaceCatalog: real.place});
  document.querySelector = real.query;
}

{
  context.adminNameDrop();
  const status = field('p', {id: 'admin-name-status'});
  const manual = field('input', {id: 'admin-name-manual'});
  manual.value = 'Новое имя';
  const basis = field('textarea', {id: 'admin-name-basis'});
  const add = field('button', {'data-name-add': '', 'data-name-effect': 'add_alias', type: 'submit'});
  const promote = field('button', {'data-name-promote': '', 'data-name-effect': 'promote', type: 'submit'});
  const form = field('form', {id: 'admin-name-form'});
  form.id = 'admin-name-form';
  form.dataset.personId = 'person:a';
  for (const child of [status, manual, basis, add, promote]) form.append(child);
  promote.closest = () => form;
  detail.children = [form];
  vm.runInContext('adminLive.entity = {id: "person:a", nameReview: {version: "name-review:1:a", preferred: {value: "Старое"}}};', context);
  const posts = [];
  const previousPost = context.adminPost;
  context.adminPost = async (path, body) => { posts.push(JSON.parse(JSON.stringify(body))); return {ok: false, status: 0, error: 'network', body: null}; };
  await context.onAdminNameSubmit({target: form, preventDefault() {}});
  const original = JSON.parse(JSON.stringify(posts[0]));
  context.onAdminNameFocus({target: promote});
  assert.equal(form.dataset.requestId, original.requestId);
  assert.equal(context.adminNameFrozen('person:a', original.requestId).effect, 'add_alias');
  await context.onAdminNameSubmit({target: form, preventDefault() {}, submitter: promote});
  assert.deepEqual(posts[1], original);
  const other = field('form', {id: 'admin-name-form'});
  other.dataset.personId = 'person:b';
  const otherStatus = field('p', {id: 'admin-name-status'});
  otherStatus.textContent = 'карточка B';
  other.append(otherStatus);
  detail.children = [other];
  context.adminFinishUnknownName(original, {mode: 'ready', kind: 'person', id: 'person:a', entity: {id: 'person:a', nameReview: {reviews: [{requestId: original.requestId, linkedFrom: null, effect: 'alias_added'}], roleLinks: [], preferred: {value: 'Старое'}}}});
  assert.equal(otherStatus.textContent, 'карточка B');
  assert.equal(other.dataset.requestId, undefined);
  assert.equal(context.adminNamePending.personId, 'person:a');
  detail.children = [form];
  context.adminRestoreNameAttempt(form, context.adminNamePending.command);
  assert.equal(form.dataset.requestId, original.requestId);
  assert.match(status.textContent, /Неизвестно, записалось ли имя/);
  context.adminPost = previousPost;
  context.adminNameDrop();
}

console.log('admin film title page: unknown readback keeps the request, a matching reread says stored');
