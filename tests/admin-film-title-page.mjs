// The Film card of «Фильмы» and its list without a Russian title, driven through the real page script over a small DOM. A save never moves the caret or erases a draft; after it the next untitled Film opens
// with the caret in the field only when the owner did nothing else. An unknown outcome keeps the same command. The last block keeps the programme Person name form.
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';

const page = fs.readFileSync('public/return-home.js', 'utf8') + '\n' + fs.readFileSync('src/admin/client.js', 'utf8') + '\n' + fs.readFileSync('src/admin/film-title-client.js', 'utf8') + '\n' + fs.readFileSync('src/admin/film-letterboxd-check-client.js', 'utf8') + '\n' + fs.readFileSync('public/admin.js', 'utf8').replace(/\nstartAdmin\(\);\s*$/, '\n');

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
          if (name !== 'img' && name !== 'input') open = child;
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
  adminFilmMetadataSection: () => '<details data-film-metadata></details>', adminBindFilmMetadata: () => {},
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
const alias = () => $('#admin-detail [data-title-alias]');
const result = () => $('#admin-detail [data-title-result]').textContent;
const note = () => ($('#admin-note').hidden ? '' : $('#admin-note').textContent);
const listed = () => root.querySelectorAll('#admin-title-queue [data-missing-row]').map(row => row.getAttribute('data-missing-row'));
const type = (input, value) => {context.adminTouch(); input.value = value; form().fire('input', {target: input});};
const press = () => {context.adminTouch(); form().fire('submit');};
const add = () => {context.adminTouch(); $('#admin-detail [data-title-add]').fire('click');};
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

// The card: poster or none, the title field and «Сохранить» first, a quiet second field, nothing else to press; the original is never put into the field.
{
  await reset();
  const html = $('#admin-detail').innerHTML;
  assert.match(html, /Название по-русски<\/label>.*Сохранить<\/button>.*Другой вариант названия<\/label>.*Режиссёр/);
  assert.equal(title().value, '');
  assert.equal(root.querySelectorAll('#admin-detail button').length, 2);
  assert.match(html, /themoviedb\.org\/movie\/949/);
  assert.doesNotMatch(html, /Показ|оценк|прогноз/i);
  press();
  assert.equal(posts.length, 0);
  assert.equal(result(), 'Введите название по-русски.');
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

// A draft in the other field, typed before the press or in flight, keeps the card: the facts are read again in place, nothing typed or focused is replaced.
for (const inFlight of [false, true]) {
  await reset();
  type(title(), 'Первый');
  if (!inFlight) type(alias(), 'Черновик');
  respond = held(saved());
  press();
  const nodes = [title(), alias()];
  if (inFlight) type(alias(), 'Черновик');
  alias().focus();
  cards['film:a'] = card('film:a', {title: 'Первый', version: 'v2'});
  release();
  await tick();
  assert.equal(url.id, 'film:a');
  assert.deepEqual([title(), alias()], nodes);
  assert.deepEqual([title().value, alias().value, result()], ['Первый', 'Черновик', 'Название сохранено.']);
  assert.equal(document.activeElement, alias());
  assert.equal(form().dataset.version, 'v2', 'the card touched during a save is read again');
  assert.equal($('#admin-detail-title').textContent, 'Первый');
  assert.deepEqual(listed(), ['film:b', 'film:c']);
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
  assert.deepEqual([url.id, title().value, form().dataset.current], ['film:a', 'Передумал', 'Первый']);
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

// «Добавить вариант» (and Enter in its field) keeps the card: the sent text leaves its field, the title draft stays.
{
  await reset();
  type(title(), 'Набираю название');
  type(alias(), 'Вариант');
  cards['film:a'] = card('film:a', {version: 'v2'});
  cards['film:a'].review.item.titleReview.options = [{value: 'Вариант', provenance: {source: 'owner', added: 'alias'}}];
  context.adminTouch();
  alias().fire('keydown', {key: 'Enter'});
  await tick();
  assert.deepEqual([posts[0].body.effect, posts[0].body.value], ['add_alias', 'Вариант']);
  assert.deepEqual([url.id, title().value, alias().value, result(), form().dataset.version], ['film:a', 'Набираю название', '', 'Вариант добавлен.', 'v2']);
  assert.match($('[data-title-variants]').innerHTML, /data-title-variant="Вариант"><span>Вариант<\/span><small>добавлен тобой<\/small>/);
  assert.deepEqual(listed(), ['film:a', 'film:b', 'film:c']);
  respond = () => reply(200, {ok: true, changed: false, reason: 'duplicate_alias'});
  type(alias(), 'Вариант');
  add();
  await tick();
  assert.equal(result(), 'Такой вариант уже есть.');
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
  assert.equal(title().value, 'Первый');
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

// A version conflict reads the card again and keeps the drafts, so the next press saves. A title changed elsewhere is shown, not replaced by the draft on its own.
{
  await reset();
  type(title(), 'Мой');
  type(alias(), 'Черновик');
  const nodes = [title(), alias()];
  respond = () => { cards['film:a'] = card('film:a', {title: 'Чужой', version: 'v7'}); return reply(409, {reason: 'version_conflict'}); };
  press();
  await tick();
  assert.match(result(), /уже изменилось/);
  assert.deepEqual([title(), alias()], nodes);
  assert.deepEqual([title().value, alias().value, form().dataset.version, form().dataset.current, $('#admin-detail-title').textContent], ['Мой', 'Черновик', 'v7', 'Чужой', 'Чужой']);
  respond = saved();
  press();
  await tick();
  assert.equal(posts[1].body.expectedVersion, 'v7');
}

// A card that could not be read again (after a conflict or a save) is read before the next write.
for (const [answer, effect] of [[reply(409, {reason: 'version_conflict'}), 'promote'], [saved(), 'add_alias']]) {
  await reset();
  const stored = cards['film:a'];
  respond = () => { delete cards['film:a']; return typeof answer === 'function' ? answer() : answer; };
  type(effect === 'promote' ? title() : alias(), 'Первый');
  const send = () => effect === 'promote' ? press() : add();
  send();
  await tick();
  assert.equal(posts.length, 1);
  assert.equal(form().dataset.stale, '1');
  type(effect === 'promote' ? title() : alias(), 'Второй');
  send();
  await tick();
  assert.equal(posts.length, 1, 'nothing is written over a version that was not read');
  assert.match(result(), /не прочитана/);
  cards['film:a'] = card('film:a', {version: 'v9'});
  send();
  await tick();
  assert.deepEqual([posts[1].body.expectedVersion, posts[1].body.value], ['v9', 'Второй']);
  cards['film:a'] = stored;
}

// The other Russian titles are offered under the field. One press fills it and writes nothing; «Сохранить» then promotes that title.
{
  await reset();
  cards['film:a'] = card('film:a', {title: 'Аферистка', reviews: [{from: {value: 'Мошенница'}, to: {value: 'Аферистка'}, effect: 'preferred_changed'}]});
  draw('film:a');
  const chips = () => $('[data-title-variants]').innerHTML;
  assert.match(chips(), /data-title-variant="Мошенница"><span>Мошенница<\/span><small>было раньше<\/small>/);
  assert.doesNotMatch(chips(), /data-title-variant="Аферистка"/);
  type(alias(), 'Черновик');
  const chip = $('[data-title-variant]');
  form().fire('click', {target: {closest: selector => selector === '[data-title-variant]' ? chip : null}});
  assert.deepEqual([title().value, alias().value, posts.length], ['Мошенница', 'Черновик', 0]);
  respond = saved();
  press();
  await tick();
  assert.deepEqual([posts[0].body.effect, posts[0].body.value], ['promote', 'Мошенница']);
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
  assert.match(result(), /Неизвестно, удалился ли вариант/);
  respond = () => { cards['film:a'] = card('film:a', {title: 'Аферистка', version: 'v2'}); return reply(200, {ok: true, changed: true}); };
  remove();
  await tick();
  assert.deepEqual(posts[1].body, posts[0].body);
  assert.deepEqual([result(), title().value, form().dataset.version], ['Вариант удалён: Опечтка', 'Черновик', 'v2']);
  assert.doesNotMatch(chips(), /Опечтка/);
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

// The journal is one closed block and shows Madrid time.
{
  await reset();
  cards['film:a'] = card('film:a', {title: 'Аферистка', reviews: [{from: {value: 'Мошенница'}, to: {value: 'Аферистка'}, at: '2026-11-01T11:00:00.000Z', basis: 'прокат'}, {effect: 'alias_added', to: {value: 'Кино'}, at: 'не дата'}]});
  draw('film:a');
  const html = $('#admin-detail').innerHTML;
  assert.match(html, /<summary>Журнал \(2\)<\/summary>/);
  assert.match(html, /Мошенница → Аферистка · 01\.11\.2026, 12:00 \(Мадрид\) · прокат/);
  assert.match(html, /добавлен вариант «Кино»/);
  assert.doesNotMatch(html, /Invalid Date/);
  assert.match(context.adminAliases({aliases: [{value: 'Л. Норд'}]}, 'person'), /<summary>Другие имена \(1\)<\/summary>/);
}

// The programme Person name form keeps its command per Person.
const detail = element('section');
detail.attrs.id = 'admin-detail';
document.querySelector = selector => selector === '#admin-detail' ? detail : detail.querySelector(selector);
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

console.log('admin film title page: the list, the card and its save keep drafts, caret and unknown commands');
