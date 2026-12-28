// AIR-1112: the list of «Люди» without a search (src/admin/person-missing-names.js) with the real person client and views over a stubbed fetch and a string-backed host, and the page script's rule for what happens after a save.
// Proves: the sparse list is read batch by batch; a line is one name and role with no control; a saved Person leaves the list and the next one is opened only when the owner has done nothing since and the saved card is
// still open; the list shows only without a search. No network.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const sources = ['client', 'person-client', 'person-view', 'person-missing-names'].map(f => fs.readFileSync('src/admin/' + f + '.js', 'utf8')).join('\n');
const page = fs.readFileSync('public/admin.js', 'utf8');
const pick = name => page.match(new RegExp('function ' + name + '\\([^)]*\\) \\{[\\s\\S]*?\\n\\}'))[0];
const ctx = vm.createContext({console, setTimeout, AbortSignal, URL, URLSearchParams, Promise, JSON, Object, Array, Number, String, Map, Set, encodeURIComponent, AbortController});
vm.runInContext(pick('adminEscape') + '\nfunction adminUrl(state){return "/admin/people?id="+encodeURIComponent(state.id||"");}\n' + sources
  + '\nlet adminOwnerKept=null,current="";const calls=[];function adminNote(text){calls.push("note:"+text)}function adminState(){return {view:"people",q:"",id:current}}function adminOpenPerson(id){calls.push("open:"+id)}function adminRender(){calls.push("render")}function adminRefreshSaved(p){calls.push("refresh:"+p.personId)}\n'
  + pick('adminNameSaved')
  + '\nglobalThis.api={adminNamelessShow,adminListRead,adminNameless,adminNamelessBind,adminNamelessLoad,adminNamelessClick,adminNamelessSync,adminNameSaved,calls,open:id=>{current=id}};', ctx);
const api = ctx.api;

const people = {'person:a': {original: 'Эбби Ли', aliases: ['Эбби Ли', 'Abbey Lee']}, 'person:b': {original: 'Jane <b>Doe</b>', aliases: []}, 'person:c': {original: 'Name C', aliases: []}, 'person:named': {original: 'Old', aliases: [], name: 'Есть'}};
const requests = [];
const json = body => ({ok: true, status: 200, json: async () => body});
const fetch = async (path, init = {}) => {
  const url = new URL(String(path), 'https://admin.test');
  requests.push({method: init.method || 'GET', path: url.pathname, query: url.search});
  if (url.pathname === '/api/admin/people/name-dead-end') {
    // the first batch holds nobody: the queue is sparse in this batch
    if (!url.searchParams.get('cursor')) return json({items: [], nextCursor: 'c1'});
    return json({items: Object.keys(people).map(id => ({personId: id, original: people[id].original})), nextCursor: null});
  }
  const id = decodeURIComponent(url.pathname.match(/^\/api\/admin\/person-id\/([^/]+)$/)[1]);
  return json({contract: 'admin-person-detail/1', verdict: 'found', authority: {mode: 'canonical'}, person: {personId: id, revision: 3, roles: ['actor'], name: {value: people[id].name || null}, originalName: people[id].original, aliases: people[id].aliases.map(value => ({value, kind: 'name'}))}});
};

let html = '';
const host = {
  hidden: true,
  set innerHTML(value) { html = String(value); }, get innerHTML() { return html; },
  addEventListener() {},
  querySelector(selector) {
    const row = selector.match(/^\[data-nameless-row="([^"]+)"\]$/);
    const pattern = row && new RegExp('<li data-nameless-row="' + row[1] + '">[\\s\\S]*?</li>');
    if (row) return pattern.test(html) ? {set outerHTML(value) { html = html.replace(pattern, () => String(value)); }, remove() { html = html.replace(pattern, ''); }} : null;
    if (selector === '[data-nameless-list]') return {insertAdjacentHTML(_where, value) { html = html.replace('</ul>', () => value + '</ul>'); }};
    if (selector === '[data-nameless-foot]') return {set innerHTML(value) { html = html.replace(/(<div data-nameless-foot>)[\s\S]*(<\/div>)$/, (_, a, z) => a + value + z); }};
    return null;
  },
};
const settle = () => new Promise(resolve => setTimeout(resolve, 10));
const ready = [];
const pauses = [];
let release;
const duplicates = new Promise(done => { release = done; });
api.adminNamelessBind(host, () => {}, {fetch, ready: row => ready.push(row.id), after: () => duplicates, pause: async ms => { pauses.push(ms); }});
api.adminNamelessSync({view: 'people', q: 'x', id: ''});
assert.equal(requests.length, 0, 'a search shows no list');
api.adminNamelessSync({view: 'people', q: '', id: ''});
await settle();
assert.equal(requests.length, 0, 'the walk waits for the answer of the duplicates');
release();
await settle();
// AIR-1243: the block is collapsed, and nothing is read until the owner opens it.
const toggle = () => api.adminNamelessClick({target: {closest: selector => (selector === '[data-nameless-toggle]' ? {} : null)}});
assert.equal(requests.length, 0, 'nothing is read on page load');
assert.equal(host.hidden, false);
assert.match(html, /<button[^>]*aria-expanded="false">Без русского имени<\/button>/);
assert.doesNotMatch(html, /data-nameless-list|data-nameless-foot/);
toggle();
await settle();
assert.match(html, /aria-expanded="true"/);
assert.deepEqual(pauses, [400], 'a pause between two requests of a walk');
assert.equal(host.hidden, false);
assert.match(html, /Без русского имени/);
assert.ok(requests.some(item => item.query.includes('cursor=c1')), 'the next batch is read on its own');
assert.ok(requests.filter(item => item.path.startsWith('/api/admin/people')).every(item => item.path === '/api/admin/people/name-dead-end'), 'the list reads only the dead-end route');
assert.match(html, /<span class="pl-name">Abbey Lee<\/span><span class="pl-role">актёр<\/span>/, 'the Latin name and the role');
assert.doesNotMatch(html.split('data-nameless-body>')[1], /Эбби Ли|<b>Doe|<button|<input|<small>|data-nameless-row="person:named"/, 'escaped; no control, no counter; a named Person is not listed');
assert.deepEqual(ready, ['person:a']);
assert.ok(requests.every(item => item.method === 'GET' && !item.path.endsWith('/filmography')));

// Closing hides the list and reads nothing; opening again shows what was read.
const read = requests.length;
toggle();
await settle();
assert.doesNotMatch(html, /data-nameless-row/);
toggle();
await settle();
assert.equal(requests.length, read, 'read once per visit');
assert.match(html, /data-nameless-row="person:a"/);

// The saved card is open and nothing was touched: the next Person is opened.
api.open('person:a');
api.adminNameSaved({personId: 'person:a'}, {value: 'Эбби Ли Кершоу'}, true);
assert.doesNotMatch(html, /data-nameless-row="person:a"/, 'the line leaves the list');
assert.deepEqual([...api.calls], ['note:Сохранено: Эбби Ли Кершоу', 'open:person:b']);
// The owner has turned to something else: nothing moves, the open card is only refreshed. Another card is open: nothing at all.
api.calls.length = 0;
api.open('person:b');
api.adminNameSaved({personId: 'person:b'}, {value: 'Б'}, false);
assert.deepEqual([...api.calls], ['note:Сохранено: Б', 'refresh:person:b']);
api.calls.length = 0;
api.open('person:b');
api.adminNameSaved({personId: 'person:c'}, {value: 'В'}, true);
assert.deepEqual([...api.calls], ['note:Сохранено: В']);
assert.match(html, /Вручную называть некого/);
// AIR-1196: empty batches are walked without a press; the end, a stop, a failure and the cap each say what they are.
{
  let plan, asked = [];
  const answer = body => ({ok: true, status: 200, json: async () => body});
  const walk = async (path, init) => {
    const url = new URL(String(path), 'https://admin.test');
    if (url.pathname !== '/api/admin/people/name-dead-end') return fetch(path, init);
    asked.push(url.searchParams.get('cursor'));
    return plan(asked.length, answer);
  };
  const press = name => api.adminNamelessClick({target: {closest: selector => (selector === name ? {} : null)}});
  api.adminNameless.deps.fetch = walk;
  const run = async next => { plan = next; asked = []; await api.adminNamelessLoad(true); await settle(); };
  await run((n, ok) => ok({items: [], nextCursor: n < 9 ? 'c' + n : null}));
  assert.equal(asked.length, 9, 'read to the end without a press');
  assert.deepEqual(asked.slice(0, 3), [null, 'c1', 'c2'], 'every request goes on from the last cursor');
  assert.match(html, /Вручную называть некого/);
  assert.doesNotMatch(html, /data-nameless-more/);
  // Coming back after an empty walk to the end reads nothing again.
  asked = [];
  api.adminNamelessSync({view: 'people', q: 'x', id: ''});
  api.adminNamelessSync({view: 'people', q: '', id: ''});
  await settle();
  assert.equal(asked.length, 0);
  await run((n, ok) => ok({items: [], nextCursor: 'c' + n}));
  assert.equal(asked.length, 30, 'the cap on automatic requests');
  assert.match(html, /Прочитана только часть[\s\S]*Продолжить/);
  assert.doesNotMatch(html, /некого/);
  await run((n, ok) => (n < 3 ? ok({items: [], nextCursor: 'c' + n}) : {ok: false, status: 503, json: async () => ({})}));
  assert.equal(asked.length, 3, 'a failure is not repeated by itself');
  assert.match(html, /Список не прочитан до конца[\s\S]*Повторить/);
  assert.doesNotMatch(html, /некого/);
  plan = (n, ok) => ok({items: [], nextCursor: null});
  asked = [];
  await press('[data-nameless-restart]');
  assert.deepEqual(asked, ['c2'], '«Повторить» goes on from where it failed');
  await run((n, ok) => ok({items: [], nextCursor: null, unavailable: {reason: 'watched_unavailable'}}));
  assert.equal(asked.length, 1);
  assert.match(html, /все имена есть\. <button[^>]*data-nameless-restart>Повторить/);
  assert.doesNotMatch(html, /некого/);
  await run((n, ok) => { if (n === 2) { assert.match(html, /прочитано порций: 1\.[\s\S]*Остановить/); press('[data-nameless-stop]'); } return ok({items: [], nextCursor: 'c' + n}); });
  assert.equal(asked.length, 2, 'stopped');
  assert.match(html, /Прочитана только часть/);
  // A search ends a walk.
  await run((n, ok) => { if (n === 2) api.adminNamelessSync({view: 'people', q: 'x', id: ''}); return ok({items: [], nextCursor: 'c' + n}); });
  assert.equal(asked.length, 2);
  api.adminNamelessSync({view: 'people', q: '', id: ''});
  await settle();
  // Coming back goes on from the saved cursor, and what was read stays.
  plan = (n, ok) => ok({items: [], nextCursor: null});
  asked = [];
  await run((n, ok) => {
    if (n === 2) api.adminNamelessSync({view: 'people', q: 'x', id: ''});
    return ok({items: n === 1 ? [{personId: 'person:c', original: 'Name C'}] : [], nextCursor: 'c' + n});
  });
  assert.match(html, /data-nameless-row="person:c"/, 'what was read stays');
  plan = (n, ok) => ok({items: [], nextCursor: null});
  asked = [];
  api.adminNamelessSync({view: 'people', q: '', id: ''});
  await settle();
  assert.deepEqual(asked, ['c1'], 'from the saved cursor, not from the start');
  assert.match(html, /data-nameless-row="person:c"[\s\S]*Name C[\s\S]*актёр/, 'its card is shown');
  // «Показать ещё» while cards are still read takes no card twice.
  {
    const cards = [];
    let pages = 0;
    api.adminNameless.deps.fetch = async (path, init = {}) => {
      const url = new URL(String(path), 'https://admin.test');
      assert.ok(init.signal, 'every read of the list can be given up');
      if (url.pathname === '/api/admin/people/name-dead-end') {
        const page = pages++;
        return answer({items: Array.from({length: 20}, (_, i) => ({personId: 'person:p' + page + '-' + i, original: 'N'})), nextCursor: page ? null : 'n1'});
      }
      cards.push(url.pathname);
      await new Promise(done => setTimeout(done, 2));
      return {ok: false, status: 503, json: async () => ({})};
    };
    const first = api.adminNamelessLoad(true);
    await settle();
    await Promise.all([first, press('[data-nameless-more]')]);
    assert.equal(cards.length, 40);
    assert.equal(new Set(cards).size, 40);
  }
  // The first line is offered and its card read after the first batch with anyone, not at the end of the walk.
  {
    let cardsAtSecond = null, cards = 0;
    ready.length = 0;
    api.adminNameless.deps.fetch = async path => {
      const url = new URL(String(path), 'https://admin.test');
      if (url.pathname !== '/api/admin/people/name-dead-end') { cards += 1; return fetch(path); }
      if (url.searchParams.get('cursor')) { await settle(); cardsAtSecond = [cards, ready.length]; return answer({items: [], nextCursor: null}); }
      return answer({items: [{personId: 'person:b', original: 'B'}], nextCursor: 'm1'});
    };
    await api.adminNamelessLoad(true);
    assert.deepEqual(cardsAtSecond, [1, 1]);
  }
  // Emptying the list does not start a walk again after «Остановить», the cap, or while the list is away.
  {
    let pages = 0, stop = false;
    api.adminNameless.deps.fetch = async path => {
      const url = new URL(String(path), 'https://admin.test');
      if (url.pathname !== '/api/admin/people/name-dead-end') return fetch(path);
      pages += 1;
      if (stop && pages === 2) press('[data-nameless-stop]');
      return answer({items: pages === 1 ? [{personId: 'person:b', original: 'B'}] : [], nextCursor: 'e' + pages});
    };
    for (const [label, stopped, away, expected] of [['stopped', true, false, 2], ['away', false, true, 6]]) {
      pages = 0;
      stop = stopped;
      await api.adminNamelessLoad(true);
      if (away) api.adminNamelessSync({view: 'people', q: 'x', id: ''});
      api.adminNameSaved({personId: 'person:b'}, {value: 'Б'}, false);
      await settle();
      assert.equal(pages, expected, label);
      if (away) { api.adminNamelessSync({view: 'people', q: '', id: ''}); await settle(); assert.ok(pages > expected, 'it goes on when the list is back'); }
    }
  }
  // A line removed while its card is read does not stop the reading of the others.
  {
    const cards = [];
    api.adminNameless.deps.fetch = async path => {
      const url = new URL(String(path), 'https://admin.test');
      if (url.pathname === '/api/admin/people/name-dead-end') return answer({items: Array.from({length: 8}, (_, i) => ({personId: 'person:q' + i, original: 'N'})), nextCursor: null});
      cards.push(url.pathname);
      await new Promise(done => setTimeout(done, 2));
      return {ok: false, status: 503, json: async () => ({})};
    };
    const walking = api.adminNamelessLoad(true);
    while (!cards.length) await new Promise(done => setTimeout(done, 0));
    api.adminNameSaved({personId: 'person:q0'}, {value: 'Б'}, false);
    api.adminNameSaved({personId: 'person:q1'}, {value: 'Б'}, false);
    await walking;
    assert.equal(cards.length, 8);
  }
  // A stale cursor on the last request of the cap is an unfinished read, not «nobody left».
  {
    let pages = 0;
    api.adminNameless.deps.fetch = async () => {
      pages += 1;
      if (pages === 30) return {ok: false, status: 400, json: async () => ({error: 'stale_cursor'})};
      return answer({items: [], nextCursor: pages > 30 ? null : 's' + pages});
    };
    // Started as the page does by itself, so the stale answer comes to a walk that is not reading from the start.
    api.adminNameless.spent = 0;
    api.adminNameless.next = 's0';
    api.adminNameless.rows.length = 0;
    await api.adminNamelessLoad(false, true);
    assert.equal(pages, 30);
    assert.doesNotMatch(html, /некого/);
    assert.match(html, /Список не прочитан до конца[\s\S]*Повторить/);
    await press('[data-nameless-restart]');
    assert.equal(pages, 31, '«Повторить» has a new cap');
    assert.match(html, /некого/);
  }
  // Never more than two card reads at once, however many lines there are.
  let flying = 0, most = 0;
  api.adminNameless.deps.fetch = async (path, init) => {
    const url = new URL(String(path), 'https://admin.test');
    if (url.pathname === '/api/admin/people/name-dead-end') return answer({items: Array.from({length: 12}, (_, i) => ({personId: 'person:a' + i, original: 'N' + i})), nextCursor: null});
    flying += 1;
    most = Math.max(most, flying);
    await new Promise(done => setTimeout(done, 2));
    flying -= 1;
    return {ok: false, status: 503, json: async () => ({})};
  };
  // Two hydrations at once share the same two places.
  await Promise.all([api.adminNamelessLoad(true), api.adminListRead(() => api.adminNameless.deps.fetch('/api/admin/person-id/x')), api.adminListRead(() => api.adminNameless.deps.fetch('/api/admin/person-id/y'))]);
  assert.equal(most, 2);
}
// The page script itself: the card is emptied before the next one is read, a refresh after a save keeps the field, and Escape in the merge search does not reach the page.
{
  const nodes = {};
  const node = () => ({attrs: {}, textContent: '', innerHTML: '<old card>', getAttribute(name) { return this.attrs[name]; }, setAttribute(name, value) { this.attrs[name] = String(value); }, focused: 0, focus() { this.focused += 1; }});
  for (const selector of ['body', '[data-owner-editor]', '[data-merge-editor]', '#admin-detail-title', '[data-owner-value]']) nodes[selector] = node();
  nodes['[data-owner-editor]'].attrs['data-owner-person'] = 'person:a';
  const log = [];
  let release;
  const sandbox = vm.createContext({log, Object, Promise, String,
    document: {querySelector: selector => nodes[selector] || null}, adminDetailHost: () => nodes.body, adminWrite: () => log.push('url'), adminState: () => ({q: 'x', view: 'people'}), adminDismissDetail: () => log.push('dismiss'),
    adminRender: () => { log.push('render:' + nodes.body.innerHTML.includes('old card')); return new Promise(resolve => { release = resolve; }); },
    adminPersonPath: id => id, adminCall: async () => ({}), adminPersonDetailView: () => ({person: {personId: 'person:a', revision: 8, name: {value: 'Новое'}}})});
  vm.runInContext('let adminTouched=0;' + ['adminClearCard', 'adminOpenPerson', 'adminRefreshSaved', 'onAdminKey'].map(pick).join('\n') + ';globalThis.api={adminOpenPerson,adminRefreshSaved,onAdminKey}', sandbox);
  const opened = sandbox.api.adminOpenPerson('person:b');
  assert.deepEqual(log, ['url', 'render:false'], 'no old field is on screen while the next card is read');
  release();
  await opened;
  const person = {personId: 'person:a', revision: 7};
  await sandbox.api.adminRefreshSaved(person);
  assert.equal(person.revision, 8);
  assert.equal(nodes['[data-owner-editor]'].attrs['data-owner-revision'], '8');
  assert.equal(nodes['[data-merge-editor]'].attrs['data-merge-revision'], '8');
  assert.equal(nodes['#admin-detail-title'].textContent, 'Новое');
  assert.equal(nodes['[data-owner-editor]'].innerHTML, '<old card>', 'the editor is not repainted');
  log.length = 0;
  sandbox.api.onAdminKey({key: 'Escape', target: {closest: selector => selector === '[data-merge-query]'}, preventDefault: () => log.push('prevented')});
  assert.deepEqual(log, []);
}
console.log('admin-person-missing-names: ok');
