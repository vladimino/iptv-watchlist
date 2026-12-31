// The Film card of «Фильмы» and its list without a Russian title, driven through the real page script over a small DOM. A save never moves the caret or erases a draft; after it the next untitled Film opens
// with the caret in the field only when the owner did nothing else. An unknown outcome keeps the same command. The last block keeps the programme Person name form.
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';

const page = fs.readFileSync('public/return-home.js', 'utf8') + '\n' + fs.readFileSync('src/admin/client.js', 'utf8') + '\n' + fs.readFileSync('src/admin/film-title-client.js', 'utf8') + '\n' + fs.readFileSync('src/admin/film-letterboxd-check-client.js', 'utf8') + '\n' + fs.readFileSync('src/admin/film-tmdb-replace-client.js', 'utf8') + '\n' + fs.readFileSync('src/admin/person-owner-view.js', 'utf8') + '\n' + fs.readFileSync('public/admin.js', 'utf8').replace(/\nstartAdmin\(\);\s*$/, '\n');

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

function field(name, attrs) {
  const node = element(name);
  Object.assign(node.attrs, attrs);
  return node;
}

// Markup written by the page, parsed into nodes that keep their identity; attribute, id, class and tag selectors, space separated.
function miniDom(tag, attrs = {}) {
  const listeners = {};
  const matches = (item, part) => part[0] === '[' ? part.slice(1, -1).split('=')[0] in item.attrs && (!part.includes('=') || item.attrs[part.slice(1, -1).split('=')[0]] === part.slice(part.indexOf('"') + 1, -2))
    : part[0] === '#' ? item.attrs.id === part.slice(1) : part[0] === '.' ? String(item.attrs.class || '').split(' ').includes(part.slice(1)) : item.tag === part;
  const dataset = new Proxy({}, {
    get: (_, key) => node.attrs['data-' + key.replace(/[A-Z]/g, c => '-' + c.toLowerCase())],
    set: (_, key, value) => { node.attrs['data-' + key.replace(/[A-Z]/g, c => '-' + c.toLowerCase())] = String(value); return true; },
    deleteProperty: (_, key) => delete node.attrs['data-' + key.replace(/[A-Z]/g, c => '-' + c.toLowerCase())],
  });
  const node = {
    tag, attrs, dataset, children: [], parent: null, value: attrs.value || '', disabled: false, hidden: 'hidden' in attrs, open: 'open' in attrs, listeners,
    classList: {toggle(name, on) {const set = new Set(String(attrs.class || '').split(' ').filter(Boolean)); if (on) set.add(name); else set.delete(name); attrs.class = [...set].join(' ');}},
    getAttribute: key => attrs[key] ?? null,
    setAttribute(key, value) {attrs[key] = String(value);},
    removeAttribute(key) {delete attrs[key];},
    addEventListener(type, fn) {(listeners[type] ||= []).push(fn);},
    fire(type, event = {}) {for (const fn of listeners[type] || []) fn({preventDefault() {}, target: node, ...event});},
    focus() {document.activeElement = node;},
    elements: () => node.children.filter(child => typeof child !== 'string'),
    all: () => node.elements().flatMap(child => [child, ...child.all()]),
    querySelectorAll(selector) {
      const parts = selector.split(' ');
      return node.all().filter(item => {
        let at = item;
        if (!matches(at, parts.at(-1))) return false;
        for (let i = parts.length - 2; i >= 0; i--) {
          do at = at.parent; while (at && !matches(at, parts[i]));
          if (!at) return false;
        }
        return true;
      });
    },
    querySelector: selector => node.querySelectorAll(selector)[0] || null,
    remove() {node.parent.children.splice(node.parent.children.indexOf(node), 1);},
    get innerHTML() {return node.children.map(child => typeof child === 'string' ? child : `<${child.tag}${Object.entries(child.attrs).map(([key, value]) => ` ${key}="${value}"`).join('')}>${child.innerHTML}${['img', 'input'].includes(child.tag) ? '' : `</${child.tag}>`}`).join('');},
    set innerHTML(html) {
      node.children = [];
      let open = node;
      for (const [token, close, name, rest] of String(html).matchAll(/<(\/?)([a-z0-9]+)([^>]*)>|[^<]+/g)) {
        if (!name) open.children.push(token);
        else if (close) open = open.parent;
        else {
          const child = miniDom(name, Object.fromEntries([...rest.matchAll(/([a-z0-9-]+)(?:="([^"]*)")?/g)].map(match => [match[1], match[2] || ''])));
          child.parent = open;
          open.children.push(child);
          if (name !== 'img' && name !== 'input' && !rest.endsWith('/')) open = child;
        }
      }
    },
    set outerHTML(html) {
      const holder = miniDom('div');
      holder.innerHTML = html;
      for (const child of holder.children) child.parent = node.parent;
      node.parent.children.splice(node.parent.children.indexOf(node), 1, ...holder.children);
    },
    set textContent(text) {node.children = [String(text)];},
    get textContent() {return node.children.map(child => typeof child === 'string' ? child : child.textContent).join('');},
  };
  return node;
}

const root = miniDom('body');
root.innerHTML = '<input id="admin-search"><p id="admin-note" hidden></p><div id="admin-title-queue" hidden></div><div id="admin-results"></div><article id="admin-detail"><div id="admin-detail-body"></div></article>';
const document = {activeElement: null, querySelector: selector => root.querySelector(selector), querySelectorAll: selector => root.querySelectorAll(selector)};
const $ = selector => root.querySelector(selector);
let ids = 0, posts = [], respond = null, cards = {}, queue = null, renders = [], url = {view: 'films', q: '', id: ''}, holdRender = null;
const context = vm.createContext({
  document, URL, URLSearchParams, Promise, Date, Intl, JSON, Object, Array, String, Number, Boolean, Map, Set, Error, RegExp, Math,
  crypto: {randomUUID: () => 'req-' + (++ids)}, setTimeout, clearTimeout,
  fetch: async (address, init) => {
    if (init?.method === 'POST') {
      posts.push({url: address, body: JSON.parse(init.body)});
      const answer = await respond(JSON.parse(init.body));
      if (!answer) throw new Error('offline');
      return answer;
    }
    const path = new URL(address, 'https://admin.test');
    if (path.pathname === '/api/admin/films') {
      const body = typeof queue === 'function' ? queue(path.searchParams) : queue;
      return {ok: !!body, status: body ? 200 : 503, json: async () => body || {}};
    }
    const id = decodeURIComponent(path.pathname.split('/').pop());
    return {ok: true, status: 200, json: async () => cards[id]};
  },
});
vm.runInContext(page, context);
const run = code => vm.runInContext(code, context);
// The address and the page read stand in; the card is drawn by the real adminDetail.
context.adminState = () => ({view: url.view, q: url.q, kind: 'film', id: url.id, sort: ''});
context.adminWrite = state => {url = {view: state.view, q: state.q, id: state.id};};
context.adminUrl = state => '/admin/films?id=' + state.id;
context.adminPlaceCatalog = () => {};
const view = id => {const built = context.adminCanonicalDetailView({body: cards[id]}); return {mode: 'ready', id, kind: 'film', entity: built.entity, canonicalDetail: built.detail};};
const draw = id => {url.id = id; context.adminDetail(view(id));};
context.adminRender = async () => {renders.push(url.id); if (holdRender) await holdRender; const id = url.id; draw(id); return view(id);};

const card = (id, {title = '', original = 'Original ' + id, version = 'v1', reviews = []} = {}) => ({
  verdict: {verdict: 'found', filmId: id, display: title ? {state: 'resolved', title: {value: title}} : {state: 'title_missing'}, claims: [{scheme: 'tmdb', value: '949'}],
    sections: {metadata: {originalTitle: original, year: 2001, poster: null, otherTitles: []}, credits: {state: 'resolved', people: [{role: 'director', name: 'Режиссёр'}]}}},
  review: {state: 'member', item: {storedId: id.slice(5), preferred: title || original, originalTitle: original, aliases: [], titleReview: {filmId: id, version, preferred: title ? {status: 'reviewed', value: title} : {status: 'missing', value: original}, reviews}}},
});
const reply = (status, body) => ({ok: status < 300, status, json: async () => body});
const saved = () => reply(200, {ok: true, changed: true});
const tick = async () => {for (let i = 0; i < 12; i++) await new Promise(resolve => setTimeout(resolve, 0));};
const form = () => $('#admin-detail [data-title-review]');
const title = () => $('#admin-detail [data-title-manual]');
const current = () => $('#admin-detail #admin-detail-title').textContent;
const rows = () => $('#admin-detail [data-title-variants]').innerHTML;
const pick = value => {context.adminTouch(); form().fire('click', {target: {closest: selector => selector === '[data-title-variant]' ? {getAttribute: () => value} : null}});};
const result = () => $('#admin-detail [data-title-result]').textContent;
const note = () => ($('#admin-note').hidden ? '' : $('#admin-note').textContent);
const listed = () => root.querySelectorAll('#admin-title-queue [data-missing-row]').map(row => row.getAttribute('data-missing-row'));
const type = (input, value) => {context.adminTouch(); input.value = value; form().fire('input', {target: input});};
const press = () => {context.adminTouch(); form().fire('submit');};
let release;
const held = answer => () => new Promise(resolve => {release = () => resolve(answer);});

run('adminMissingBind(document.querySelector("#admin-title-queue"), () => {}, null)');
async function reset(open = 'film:a') {
  context.adminTitleDrop();
  posts = []; renders = []; holdRender = null; respond = saved; url = {view: 'films', q: '', id: ''}; document.activeElement = null;
  cards = {'film:a': card('film:a'), 'film:b': card('film:b'), 'film:c': card('film:c')};
  queue = {items: ['a', 'b', 'c'].map(id => ({filmId: 'film:' + id, originalTitle: 'Original ' + id, year: 2001})).concat({filmId: null, originalTitle: 'Unmapped'}), nextCursor: null};
  run('adminMissing.saved.clear(); adminMissing.visible = false; adminTitleFlights.clear(); adminNote("")');
  context.adminMissingSync(context.adminState());
  await tick();
  draw(open);
}

// The list: one line each with title and year; a failed read is not an empty list; an empty page with a cursor is walked.
{
  await reset();
  assert.deepEqual(listed(), ['film:a', 'film:b', 'film:c']);
  assert.match($('#admin-title-queue').innerHTML, />Original a<\/span><span class="pl-role">2001</);
  assert.doesNotMatch($('#admin-title-queue').innerHTML, /Unmapped|<input|программ|Показ/);
  queue = null;
  await context.adminMissingLoad();
  assert.match($('#admin-title-queue').innerHTML, /Список не прочитан/);
  const asked = [];
  queue = params => (asked.push([params.get('population'), params.get('cursor')]), params.get('cursor') ? {items: [], nextCursor: null} : {items: [], nextCursor: 'next'});
  await context.adminMissingLoad();
  assert.match($('#admin-title-queue').innerHTML, /Список пуст/);
  assert.deepEqual(asked, [['all', null], ['all', 'next']], 'the whole catalogue, and an empty page is walked');
  queue = params => ({items: [{filmId: params.get('cursor') ? 'film:z' : 'film:a', originalTitle: 'x'}], nextCursor: params.get('cursor') ? null : 'next'});
  await context.adminMissingLoad();
  assert.match($('#admin-title-queue').innerHTML, /data-missing-more="">Показать ещё/);
  await context.adminMissingMore();
  assert.deepEqual(listed(), ['film:a', 'film:z'], 'the next page is added below');
  assert.doesNotMatch($('#admin-title-queue').innerHTML, /data-missing-more/);
  context.adminMissingSync({view: 'films', q: 'x', id: ''});
  assert.equal($('#admin-title-queue').hidden, true, 'a search hides the list');
}

// The card: the current title is read-only, one empty field with «Добавить», nothing else to press; the original is never put into the field.
{
  await reset();
  const html = $('#admin-detail').innerHTML;
  assert.match(html, /<span class="fc-home"><\/span><h2 [^>]*>Original film:a<\/h2>.*data-title-field="">.*Добавить<\/button>.*Режиссёр/, 'without a Russian title nothing is marked main and the field is open');
  assert.doesNotMatch(html, /Сохранить|Другой вариант названия/);
  assert.equal(title().value, '');
  assert.equal(root.querySelectorAll('#admin-detail [data-title-add]').length, 1);
  assert.equal($('#admin-detail [data-title-open]').hidden, true);
  assert.match(html, /themoviedb\.org\/movie\/949/);
  assert.doesNotMatch(html, /Показ|оценк|прогноз/i);
  press();
  assert.equal(posts.length, 0);
  assert.equal(result(), 'Впиши название по-русски.');
}

// Nothing else done: the next untitled Film opens at once with the caret in its field, and the saved line leaves the list.
{
  await reset();
  type(title(), '  Первый   фильм ');
  press();
  await tick();
  assert.deepEqual(posts[0].body, {filmId: 'film:a', requestId: posts[0].body.requestId, mode: 'manual', value: 'Первый фильм', expectedVersion: 'v1', effect: 'promote'});
  assert.equal(posts[0].url, '/api/admin/films/a/title-review');
  assert.equal(url.id, 'film:b');
  assert.equal(document.activeElement, title());
  assert.deepEqual(listed(), ['film:b', 'film:c']);
  assert.equal(note(), 'Сохранено: Первый фильм');
}

// While the next card loads the old one is already gone, and what the owner does meanwhile keeps the caret.
{
  await reset();
  let load;
  holdRender = new Promise(resolve => {load = resolve;});
  type(title(), 'Первый');
  press();
  await tick();
  assert.equal(title(), null, 'no old field to type into');
  const search = $('#admin-search');
  context.adminTouch();
  search.focus();
  load();
  await tick();
  assert.equal(document.activeElement, search);
}

// Saving the last loaded line reads the next page first and opens the line that follows.
{
  await reset();
  const rows = ids => ids.map(id => ({filmId: 'film:' + id, originalTitle: 'Original ' + id, year: 2001}));
  queue = params => (params.get('cursor') ? {items: rows(['c']), nextCursor: null} : {items: rows(['a', 'b']), nextCursor: 'next'});
  await context.adminMissingLoad();
  draw('film:b');
  type(title(), 'Второй');
  press();
  await tick();
  assert.equal(url.id, 'film:c');
  assert.deepEqual(listed(), ['film:a', 'film:c']);
}

// Text typed over the sent title while in flight stays, and the card does not move on.
{
  await reset();
  type(title(), 'Первый');
  respond = held(saved());
  press();
  type(title(), 'Передумал');
  press();
  assert.equal(posts.length, 1, 'a second press while the first is in flight writes nothing');
  cards['film:a'] = card('film:a', {title: 'Первый', version: 'v2'});
  release();
  await tick();
  assert.deepEqual([url.id, title().value, form().dataset.current, current()], ['film:a', 'Передумал', 'Первый', 'Первый']);
  assert.equal($('#admin-detail-title').textContent, 'Первый');
  assert.deepEqual(listed(), ['film:b', 'film:c']);
}

// Another card opened meanwhile is not touched; the outcome is named at the top.
for (const [answer, words] of [[saved(), /^Сохранено: Первый$/], [reply(409, {reason: 'version_conflict'}), /^Не сохранено \(«Original film:a»\): .*уже изменилось/], [null, /^Не сохранено \(«Original film:a»\): Нет ответа/]]) {
  await reset();
  type(title(), 'Первый');
  respond = held(answer);
  press();
  context.adminTouch();
  draw('film:c');
  type(title(), 'Чужой черновик');
  title().focus();
  release();
  await tick();
  assert.deepEqual([url.id, title().value, result()], ['film:c', 'Чужой черновик', '']);
  assert.equal(document.activeElement, title());
  assert.match(note(), words);
  assert.deepEqual(renders, []);
}

// Back on a card whose save is still in flight: it is busy and sends nothing.
{
  await reset();
  type(title(), 'Первый');
  respond = held(saved());
  press();
  draw('film:c');
  draw('film:a');
  type(title(), 'Ещё');
  press();
  assert.equal(posts.length, 1);
  cards['film:a'] = card('film:a', {title: 'Первый', version: 'v2'});
  release();
  await tick();
  assert.deepEqual([url.id, title().value, form().dataset.version], ['film:a', 'Ещё', 'v2']);
}

// A titled Film: «Добавить» records a variant, the title stays, the field empties and the variant is listed with «Сделать главным».
{
  await reset();
  cards['film:a'] = card('film:a', {title: 'Главное'});
  draw('film:a');
  cards['film:a'] = card('film:a', {title: 'Главное', version: 'v2'});
  cards['film:a'].review.item.titleReview.options = [{value: 'Вариант', provenance: {source: 'owner', authority: 'owner', added: 'alias'}}, {value: 'Привезённое', provenance: {source: 'tmdb', imported: 'tmdb'}}];
  type(title(), 'Вариант');
  press();
  await tick();
  assert.deepEqual([posts[0].body.effect, posts[0].body.value], ['add_alias', 'Вариант']);
  assert.deepEqual([url.id, current(), title().value, result(), form().dataset.version], ['film:a', 'Главное', '', 'Вариант добавлен.', 'v2']);
  assert.match(rows(), /<button [^>]*data-title-variant="Вариант"[^>]*title="Сделать главным">.*<span class="fc-name">Вариант <small>добавлен тобой<\/small><\/span>/);
  assert.match(rows(), /Привезённое <small>TMDB<\/small>/, 'a title a source brought later is offered');
  assert.deepEqual(listed(), ['film:a', 'film:b', 'film:c']);
  // A title the Film already has but the list leaves out is listed after the press.
  respond = () => reply(200, {ok: true, changed: false, reason: 'duplicate_alias'});
  type(title(), 'Уже было');
  press();
  await tick();
  assert.equal(result(), 'Такой вариант уже есть.');
  assert.match(rows(), /data-title-variant="Уже было"/);
  assert.equal(title().value, '');
}

// An unknown outcome keeps the same command, also after another card; an edited field is a new one.
{
  await reset();
  respond = () => null;
  type(title(), 'Первый');
  press();
  await tick();
  assert.match(result(), /Нет ответа от сервера/);
  draw('film:c');
  draw('film:a');
  assert.equal(title().value, 'Первый');
  press();
  await tick();
  assert.deepEqual(posts[1].body, posts[0].body);
  type(title(), 'Второй');
  press();
  await tick();
  assert.notEqual(posts[2].body.requestId, posts[0].body.requestId);
}

// After an unknown «Сделать главным», «Добавить» with the same text is another command: the effect differs.
{
  await reset();
  cards['film:a'] = card('film:a', {title: 'Аферистка', reviews: [{from: {value: 'Мошенница'}, to: {value: 'Аферистка'}, effect: 'preferred_changed'}]});
  draw('film:a');
  respond = () => null;
  pick('Мошенница');
  await tick();
  type(title(), 'Мошенница');
  press();
  await tick();
  assert.deepEqual(posts.map(post => post.body.effect), ['promote', 'add_alias']);
  assert.notEqual(posts[1].body.requestId, posts[0].body.requestId);
}

// Every variant with the owner's authority is listed, however many.
{
  const options = Array.from({length: 9}, (_, i) => ({value: 'Мой ' + i, provenance: {authority: 'owner', source: 'owner'}}));
  assert.equal(context.adminRussianChoices({options, preferred: {status: 'reviewed', value: 'Главное'}}).length, 9);
}

// readback_failed: the reread proves the save by its audit entry, or the command stays.
for (const landed of [true, false]) {
  await reset();
  respond = body => {
    cards['film:a'] = card('film:a', landed ? {title: 'Первый', version: 'v2', reviews: [{requestId: body.requestId, effect: 'preferred_changed', to: {value: 'Первый'}, version: {after: 'v2'}}]} : {});
    return reply(503, {reason: 'readback_failed'});
  };
  type(title(), 'Первый');
  press();
  await tick();
  assert.equal(title().value, landed ? '' : 'Первый');
  assert.equal(current(), landed ? 'Первый' : 'Original film:a');
  assert.match(result(), landed ? /^Название сохранено\.$/ : /Неизвестно, записалось ли название/);
  assert.equal(run('adminTitlePending') === null, landed);
}

// Refusals are words, drop the command and keep the card.
for (const [status, reason, words] of [[409, 'version_conflict', /уже изменилось/], [400, 'invalid_title', /не подходит/], [404, 'missing_film', /нельзя/], [503, 'writes_held', /приостановлена/], [403, 'forbidden', /не изменено/]]) {
  await reset();
  respond = () => reply(status, {reason});
  type(title(), 'Первый');
  press();
  await tick();
  assert.match(result(), words, reason);
  assert.doesNotMatch(result(), /_/);
  assert.equal(run('adminTitlePending'), null, reason);
  assert.equal(url.id, 'film:a');
}

// A version conflict reads the card again and keeps the draft. A title changed elsewhere is shown, and the next press adds beside it.
{
  await reset();
  type(title(), 'Мой');
  const node = title();
  respond = () => { cards['film:a'] = card('film:a', {title: 'Чужой', version: 'v7'}); return reply(409, {reason: 'version_conflict'}); };
  press();
  await tick();
  assert.match(result(), /уже изменилось/);
  assert.equal(title(), node);
  assert.deepEqual([title().value, form().dataset.version, form().dataset.current, current(), $('#admin-detail-title').textContent], ['Мой', 'v7', 'Чужой', 'Чужой', 'Чужой']);
  respond = saved;
  press();
  await tick();
  assert.deepEqual([posts[1].body.expectedVersion, posts[1].body.effect], ['v7', 'add_alias']);
}

// A card that could not be read again (after a conflict or a save) is read before the next write.
for (const answer of [() => reply(409, {reason: 'version_conflict'}), saved]) {
  await reset();
  cards['film:a'] = card('film:a', {title: 'Было'});
  draw('film:a');
  const stored = cards['film:a'];
  respond = () => { delete cards['film:a']; return answer(); };
  type(title(), 'Первый');
  press();
  await tick();
  assert.equal(posts.length, 1);
  assert.equal(form().dataset.stale, '1');
  type(title(), 'Второй');
  press();
  await tick();
  assert.equal(posts.length, 1, 'nothing is written over a version that was not read');
  assert.match(result(), /не прочитана/);
  cards['film:a'] = card('film:a', {title: 'Было', version: 'v9'});
  press();
  await tick();
  assert.deepEqual([posts[1].body.expectedVersion, posts[1].body.value], ['v9', 'Второй']);
  cards['film:a'] = stored;
}

// The other Russian titles are listed read-only. «Сделать главным» promotes one at once and keeps the draft; the previous one stays in the list.
{
  await reset();
  cards['film:a'] = card('film:a', {title: 'Аферистка', reviews: [{from: {value: 'Мошенница'}, to: {value: 'Аферистка'}, effect: 'preferred_changed'}]});
  draw('film:a');
  assert.match(rows(), /Мошенница <small>было раньше<\/small>/);
  assert.doesNotMatch(rows(), /data-title-variant="Аферистка"/);
  type(title(), 'Черновик');
  respond = () => { cards['film:a'] = card('film:a', {title: 'Мошенница', version: 'v2', reviews: [{from: {value: 'Аферистка'}, to: {value: 'Мошенница'}, effect: 'preferred_changed'}]}); return saved(); };
  pick('Мошенница');
  await tick();
  assert.deepEqual([posts[0].body.effect, posts[0].body.value, posts.length], ['promote', 'Мошенница', 1]);
  assert.deepEqual([current(), title().value], ['Мошенница', 'Черновик']);
  assert.match(rows(), /data-title-variant="Аферистка"/);
}

// «×» stands only on a variant the owner added. It sends one removal, keeps the drafts, and an unknown outcome repeats the same command.
{
  await reset();
  cards['film:a'] = card('film:a', {title: 'Аферистка'});
  cards['film:a'].review.item.titleReview.options = [{value: 'Опечтка', provenance: {source: 'owner', authority: 'owner', added: 'alias'}}, {value: 'Словарное', provenance: {source: 'dictionary'}}];
  draw('film:a');
  const chips = () => $('[data-title-variants]').innerHTML;
  assert.deepEqual([...chips().matchAll(/data-title-remove="([^"]*)"/g)].map(found => found[1]), ['Опечтка']);
  assert.match(chips(), /aria-label="Удалить вариант «Опечтка»"/);
  const cross = {getAttribute: () => 'Опечтка'};
  const remove = () => form().fire('click', {target: {closest: selector => selector === '[data-title-remove]' ? cross : null}});
  type(title(), 'Черновик');
  respond = () => null;
  remove();
  await tick();
  assert.deepEqual([posts[0].body.effect, posts[0].body.mode, posts[0].body.value], ['remove_alias', 'alias', 'Опечтка']);
  assert.match(result(), /Неизвестно, удалилось ли название/);
  respond = () => { cards['film:a'] = card('film:a', {title: 'Аферистка', version: 'v2'}); return reply(200, {ok: true, changed: true}); };
  remove();
  await tick();
  assert.deepEqual(posts[1].body, posts[0].body);
  assert.deepEqual([result(), title().value, form().dataset.version], ['Вариант удалён: Опечтка', 'Черновик', 'v2']);
  assert.doesNotMatch(chips(), /Опечтка/);
}

// AIR-1160: the owner's main title, the only Russian one, is edited and removed on its own line; after a removal the card shows the original and the field.
{
  await reset();
  const owned = (title, version) => {
    const value = card('film:a', {title, version});
    if (title) value.review.item.titleReview.preferred.authority = 'owner';
    return value;
  };
  cards['film:a'] = owned('тест', 'v1');
  draw('film:a');
  const tools = () => $('#admin-detail [data-title-main-tools]').innerHTML;
  const click = (attr, value) => form().fire('click', {target: {closest: selector => selector === `[${attr}]` ? {getAttribute: () => value} : null}});
  assert.match(tools(), /data-title-edit="тест".*data-title-remove="тест"/);
  click('data-title-edit', 'тест');
  assert.equal(title().value, 'тест');
  type(title(), 'Затерянные в космосе');
  respond = () => { cards['film:a'] = owned('Затерянные в космосе', 'v2'); return saved(); };
  press();
  await tick();
  assert.deepEqual([posts[0].body.effect, posts[0].body.value, posts[0].body.replaces], ['promote', 'Затерянные в космосе', 'тест']);
  assert.deepEqual([current(), title().value, form().dataset.replaces], ['Затерянные в космосе', '', undefined]);
  respond = () => { cards['film:a'] = owned('', 'v3'); return saved(); };
  click('data-title-remove', 'Затерянные в космосе');
  await tick();
  assert.deepEqual([posts[1].body.effect, posts[1].body.value], ['remove_alias', 'Затерянные в космосе']);
  assert.deepEqual([current(), tools(), form().dataset.current, result()], ['Original film:a', '', '', 'Название удалено: Затерянные в космосе']);
}

// The card left and opened again while a removal is in flight: the card on screen is the one read after the answer.
{
  await reset();
  const withVariant = version => {
    const value = card('film:a', {title: 'Аферистка', version});
    value.review.item.titleReview.options = version === 'v1' ? [{value: 'Опечтка', provenance: {source: 'owner', authority: 'owner', added: 'alias'}}] : [];
    return value;
  };
  cards['film:a'] = withVariant('v1');
  draw('film:a');
  respond = held(reply(200, {ok: true, changed: true}));
  form().fire('click', {target: {closest: selector => selector === '[data-title-remove]' ? {getAttribute: () => 'Опечтка'} : null}});
  await tick();
  draw('film:b');
  draw('film:a');
  cards['film:a'] = withVariant('v2');
  release();
  await tick();
  assert.deepEqual([result(), form().dataset.version], ['Вариант удалён: Опечтка', 'v2']);
  assert.doesNotMatch($('[data-title-variants]').innerHTML, /Опечтка/);
}

// A card without a form says why: two saved records do not go away by repeating.
{
  const closed = reason => context.adminTitleClosed({filmId: 'film:a', review: {state: 'unavailable', reason}});
  assert.match(closed('two_owner_entries'), /две твои сохранённые записи.*Повтор не поможет.*<code>film:a<\/code>/);
  assert.match(closed('ambiguous_review_subject'), /двумя ключами.*Повтор не поможет/);
  assert.match(closed('snapshot_unavailable'), /повторите позже/);
}

// The journal is plain log rows, the newest first: the Madrid date and what changed.
{
  await reset();
  cards['film:a'] = card('film:a', {title: 'Аферистка', reviews: [{from: {value: 'Мошенница'}, to: {value: 'Аферистка'}, at: '2026-11-01T23:30:00.000Z'}, {effect: 'alias_added', to: {value: 'Кино'}, at: 'не дата'}]});
  draw('film:a');
  const html = $('#admin-detail').innerHTML;
  assert.match(html, /<h3>Журнал<\/h3><ol><li><time><\/time><span>Добавлено название «Кино»<\/span><\/li><li><time>02\.11\.2026<\/time><span>Название: Мошенница → Аферистка<\/span>/);
  assert.doesNotMatch(html, /Invalid Date|<details/);
}

// «+ Добавить название»: a titled Film shows the field only after a press.
{
  await reset();
  cards['film:a'] = card('film:a', {title: 'Главное'});
  draw('film:a');
  const field = $('#admin-detail [data-title-field]'), link = $('#admin-detail [data-title-open]');
  assert.deepEqual([field.hidden, link.hidden], [true, false]);
  form().fire('click', {target: {closest: selector => selector === '[data-title-open]' ? link : null}});
  assert.deepEqual([field.hidden, link.hidden, document.activeElement === title()], [false, true, true]);
}

// «Названия на других языках» is read from TMDB on a press; a failed read is asked again, an answer is kept while the card stands.
{
  await reset();
  cards['film:a'] = card('film:a', {title: 'Главное'});
  draw('film:a');
  const asked = [], answers = [{state: 'unavailable'}, {state: 'ready', original: {language: 'en', title: 'Original'}, translations: [], alternatives: []}];
  const plain = context.fetch;
  context.fetch = async (address, init) => address.endsWith('/titles') ? (asked.push(address), reply(200, answers.shift())) : plain(address, init);
  const toggle = $('#admin-detail [data-film-titles-toggle]'), slot = $('#admin-detail [data-film-titles]');
  const hit = async () => {toggle.fire('click'); await tick();};
  assert.equal(asked.length, 0);
  await hit();
  assert.match(slot.innerHTML, /TMDB сейчас не отвечает/);
  await hit();
  assert.equal(slot.hidden, true);
  await hit();
  assert.match(slot.innerHTML, /<dt>Английский<\/dt><dd>Original<\/dd>/);
  await hit(); await hit();
  assert.deepEqual(asked, Array(2).fill('/api/admin/films/film%3Aa/titles'));
  context.fetch = plain;
}

console.log('admin film title page: the list, the card and its save keep drafts, caret and unknown commands');
