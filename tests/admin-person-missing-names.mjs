// AIR-1112: «Нет имени по-русски» of the section «Люди» (src/admin/person-missing-names.js) with the real person client, views and save, over a stubbed fetch and a string-backed host. Proves: the sparse queue is read batch by
// batch; a line shows the Latin name and up to three films; one press sends the preview and the confirm with its digest and the line leaves; an empty field sends nothing; a refusal and an unknown outcome are words and the
// line stays; an unknown outcome is checked by a read, never re-sent; the list shows only without a search and without a card. No network.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const sources = ['client', 'person-name-client', 'person-client', 'person-view', 'person-owner-view', 'person-owner-client', 'person-missing-names'].map(f => fs.readFileSync('src/admin/' + f + '.js', 'utf8')).join('\n');
const escapeSource = fs.readFileSync('public/admin.js', 'utf8').match(/function adminEscape\(value\) \{[\s\S]*?\n\}/)[0];
const ctx = vm.createContext({console, URL, URLSearchParams, Promise, JSON, Object, Array, Number, String, Map, Set, encodeURIComponent, AbortController});
vm.runInContext(escapeSource + '\nfunction adminUrl(state){return "/admin/people?id="+encodeURIComponent(state.id||"");}\n' + sources + '\nglobalThis.api={adminNameless,adminNamelessBind,adminNamelessSync,adminNamelessClick,adminNamelessInput,adminNamelessMarkup};', ctx);
const api = ctx.api;

const people = {'person:a': {original: 'Эбби Ли', aliases: ['Эбби Ли', 'Abbey Lee']}, 'person:b': {original: 'Jane <b>Doe</b>', aliases: []}};
const names = {};
const requests = [];
let confirmAnswer = 'applied';
let held = null;
const json = (status, body) => ({ok: status < 300, status, json: async () => body});
const fetch = async (path, init = {}) => {
  const url = new URL(String(path), 'https://admin.test');
  requests.push({method: init.method || 'GET', path: url.pathname, query: url.search, body: init.body ? JSON.parse(init.body) : null});
  if (url.pathname === '/api/admin/overview') return json(200, {queues: [{kind: 'person', code: 'localization-missing', count: 2}]});
  if (url.pathname === '/api/admin/people') {
    // the first batch holds nobody: the queue is sparse among all People of the programme
    if (!url.searchParams.get('cursor')) return json(200, {items: [], nextCursor: 'c1'});
    return json(200, {items: Object.keys(people).filter(id => !names[id]).map(id => ({personId: id, original: people[id].original})), nextCursor: null});
  }
  const read = url.pathname.match(/^\/api\/admin\/person-id\/([^/]+)(\/filmography)?$/);
  if (read) {
    const id = decodeURIComponent(read[1]);
    if (read[2]) return json(200, {contract: 'admin-person-filmography/1', verdict: 'found', films: ['Первый', 'Второй', 'Третий'].map((title, i) => ({filmId: 'film:' + i, readable: true, roles: [], title: {value: title}}))});
    return json(200, {contract: 'admin-person-detail/1', verdict: 'found', authority: {mode: 'canonical'}, person: {personId: id, revision: 3, name: {value: names[id] || null}, originalName: people[id].original, aliases: people[id].aliases.map(value => ({value, kind: 'name'}))}});
  }
  const post = JSON.parse(init.body);
  if (post.ownerPreview) return json(200, {ok: true, preview: {digest: 'd'.repeat(64)}});
  if (held) await held;
  if (confirmAnswer === 'lost') throw new Error('lost');
  if (confirmAnswer === 'held') return json(503, {error: 'person_owner_writes_held'});
  names[post.personId] = post.ownerConfirm.input.value;
  return json(200, {ok: true, result: {state: 'applied'}});
};

// A string-backed section. Each row, the list and the parts around it are their own nodes; `repaints` counts paints of the whole section.
let html = '', repaints = 0;
const focused = [];
const body = {};
const doc = {activeElement: body, body};
const rowPattern = id => new RegExp('<li data-nameless-row="' + id + '"[\\s\\S]*?</li>');
const fields = new Map();
const fieldOf = id => { if (!fields.has(id)) fields.set(id, {row: id, focus() { focused.push(id); doc.activeElement = this; }}); return fields.get(id); };
const part = (open, close) => new RegExp('(' + open + ')[\\s\\S]*?(' + close + ')');
const swap = (pattern, value) => { html = html.replace(pattern, (_, a, z) => a + value + z); };
const host = {
  hidden: true, ownerDocument: doc,
  set innerHTML(value) { repaints += 1; html = String(value); }, get innerHTML() { return html; },
  addEventListener() {},
  querySelector(selector) {
    const row = selector.match(/^\[data-nameless-row="([^"]+)"\]$/);
    if (row) return rowPattern(row[1]).test(html) ? {set outerHTML(value) { html = html.replace(rowPattern(row[1]), () => String(value)); }, remove() { html = html.replace(rowPattern(row[1]), ''); }, contains: node => node?.row === row[1], querySelector: () => fieldOf(row[1])} : null;
    if (selector === '#admin-nameless-title') return {set innerHTML(value) { swap(part('<h2 id="admin-nameless-title">', '</h2>'), value); }};
    if (selector === '[data-nameless-saved]') return {set textContent(value) { swap(part('<p data-nameless-saved role="status">', '</p>'), value); }};
    if (selector === '[data-nameless-foot]') return {set innerHTML(value) { swap(/(<div data-nameless-foot>)[\s\S]*(<\/div>)$/, value); }};
    if (selector === '[data-nameless-list]') return {insertAdjacentHTML(_where, value) { html = html.replace('</ul>', () => value + '</ul>'); }};
    return null;
  },
};
const settle = () => new Promise(resolve => setTimeout(resolve, 10));
const target = (id, control, value) => ({value, closest: selector => (selector === '[data-nameless-row]' ? {getAttribute: () => id} : selector === control ? {} : null)});
const press = async (id, control) => { await api.adminNamelessClick({target: target(id, control)}); await settle(); };
const type = (id, value) => api.adminNamelessInput({target: target(id, '[data-nameless-input]', value)});
const posts = () => requests.filter(item => item.method === 'POST');

api.adminNamelessBind(host, () => {}, {fetch});
api.adminNamelessSync({view: 'people', q: 'x', id: ''});
assert.equal(requests.length, 0, 'a search shows no list');
api.adminNamelessSync({view: 'people', q: '', id: ''});
await settle();
assert.equal(host.hidden, false);
assert.match(html, /Нет имени по-русски <small>2<\/small>|Нет имени по-русски/);
assert.match(html, />Abbey Lee<\/a>/, 'the Latin name, not the Russian spelling kept as the original');
assert.doesNotMatch(html, /Эбби Ли/);
assert.match(html, /Фильмы: Первый, Второй, Третий/);
assert.doesNotMatch(html, /<b>Doe/, 'escaped');
assert.ok(requests.some(item => item.query.includes('cursor=c1')), 'the next batch is read on its own');
assert.ok(requests.filter(item => item.path.endsWith('/filmography')).every(item => item.query.includes('limit=3')));

await press('person:a', '[data-nameless-save]');
assert.equal(posts().length, 0, 'an empty field sends nothing');
assert.match(html, /Проверь имя/);

type('person:a', 'Эбби Ли Кершоу');
confirmAnswer = 'held';
await press('person:a', '[data-nameless-save]');
assert.match(html, /Запись решений владельца удержана\. Ничего не записано/);
assert.match(html, /value="Эбби Ли Кершоу"/, 'the typed name stays');

confirmAnswer = 'lost';
await press('person:a', '[data-nameless-save]');
assert.match(html, /неизвестно, записалось ли имя/);
assert.match(html, /data-nameless-check/);
const sent = posts().length;
await press('person:a', '[data-nameless-save]');
assert.equal(posts().length, sent, 'an unknown outcome is not sent again');
await press('person:a', '[data-nameless-check]');
assert.match(html, /Имя не записано\. Можно сохранить ещё раз/);

confirmAnswer = 'applied';
const before = posts().length;
await press('person:a', '[data-nameless-save]');
const [preview, confirm] = posts().slice(before);
assert.equal(preview.body.ownerPreview.value, 'Эбби Ли Кершоу');
assert.deepEqual(confirm.body.ownerConfirm, {input: preview.body.ownerPreview, digest: 'd'.repeat(64)});
assert.doesNotMatch(html, /data-nameless-row="person:a"/, 'the line leaves the list');
assert.match(html, /Сохранено: Эбби Ли Кершоу — Abbey Lee/);
assert.match(html, /data-nameless-row="person:b"/);
assert.deepEqual(focused, ['person:b'], 'with the focus nowhere the next field takes it');
assert.equal(repaints, 1, 'one paint of the whole section: a saved line is removed alone');

// Typing elsewhere while a save is in flight: the focus stays, the other line and its draft are untouched.
for (const id of ['person:c', 'person:d', 'person:e']) people[id] = {original: 'Name ' + id.slice(-1), aliases: []};
delete names['person:a'];
api.adminNamelessSync({view: 'people', q: 'x', id: ''});
api.adminNamelessSync({view: 'people', q: '', id: ''});
await settle();
for (const [label, act] of [['another field', () => { doc.activeElement = fieldOf('person:e'); type('person:e', 'Пятый'); }], ['the search box', () => { doc.activeElement = {}; }]]) {
  const id = label === 'another field' ? 'person:c' : 'person:d';
  type(id, 'Имя ' + id.slice(-1));
  doc.activeElement = fieldOf(id);
  let release;
  held = new Promise(resolve => { release = resolve; });
  focused.length = 0;
  const painted = repaints;
  const pending = api.adminNamelessClick({target: target(id, '[data-nameless-save]')});
  await settle();
  doc.activeElement = body;
  act();
  release();
  await pending;
  await settle();
  held = null;
  assert.equal(html.includes('data-nameless-row="' + id + '"'), false, label);
  assert.deepEqual(focused, [], 'the focus does not jump: ' + label);
  assert.equal(repaints, painted, 'the other lines are not repainted: ' + label);
}
assert.match(html, /data-nameless-row="person:e"/);
assert.equal(api.adminNameless.drafts['person:e'], 'Пятый', 'the draft of another line stays');

// «Проверить» names what is stored, not what was typed.
type('person:e', 'Набранное');
confirmAnswer = 'lost';
await press('person:e', '[data-nameless-save]');
names['person:e'] = 'Записанное';
await press('person:e', '[data-nameless-check]');
assert.match(html, /Сохранено: Записанное — Name e/);

api.adminNamelessSync({view: 'people', q: '', id: 'person:b'});
assert.equal(host.hidden, true, 'a card hides the list');
console.log('admin-person-missing-names: ok');
