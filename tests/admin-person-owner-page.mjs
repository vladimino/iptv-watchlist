// AIR-982 S6a: the owner editor UI. The REAL markup (src/admin/person-owner-view.js, src/admin/person-view.js), the REAL controller and shared POST client (src/admin/person-owner-client.js, person-name-client.js) driven over the
// REAL Admin write route and the real writers through a string-backed slot. Proves every editor state is its own visible state (idle, busy, preview with the exact consequences, confirmed/applied, replayed, refused with a typed
// text, stale revision, digest mismatch, unit bound, network failure), the explicit confirmation step (nothing is POSTed to the confirm route until the owner presses it, and only with the digest of the shown preview),
// escaping, a card without the editor for redirected, legacy and read-only states, and the page script wiring. Offline scratch sqlite only.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {ownerWorld, TA, TD, LA, IMDB, rows, rev} from './support/person-owner-fixture.mjs';
import {ownerRouteHarness} from './support/person-owner-route-harness.mjs';
import {personDetailVerdict} from '../src/person-detail-route.js';

const file = await ownerWorld({index: true});
const h = ownerRouteHarness(file);
const read = async () => personDetailVerdict(h.env, encodeURIComponent(TA));
const sources = ['src/admin/client.js', 'src/admin/person-name-client.js', 'src/admin/person-client.js', 'src/admin/person-view.js', 'src/admin/person-owner-view.js', 'src/admin/person-owner-client.js', 'src/admin/person-merge-view.js', 'src/admin/person-merge-client.js'].map(f => fs.readFileSync(f, 'utf8')).join('\n');
const escapeSource = fs.readFileSync('public/admin.js', 'utf8').match(/function adminEscape\(value\) \{[\s\S]*?\n\}/)[0];
const ctx = vm.createContext({console, URL, URLSearchParams, Promise, JSON, Object, Array, Number, String, Map, Set, encodeURIComponent, setTimeout, clearTimeout, AbortController});
vm.runInContext(escapeSource + '\nfunction adminUrl(state){return "/admin?id="+encodeURIComponent(state.id||"");}\n' + sources + '\nglobalThis.api={adminPersonOwnerEditor,adminPersonOwnerMount,adminPersonDetailPanel,adminOwnerRefusalText,ADMIN_OWNER_REFUSAL_TEXT,ADMIN_OWNER_RESULT_TEXT};', ctx);
const api = ctx.api;

// ---- a string-backed slot ----
function slotFor(detail, {initial = null, fetch = h.fetch, reload = async () => { reloads += 1; }} = {}) {
  let html = api.adminPersonOwnerEditor(detail.person, {phase: 'idle'});
  const handlers = [];
  const field = {value: ''};
  const host = {
    querySelector(selector) {
      if (selector === '[data-owner-editor]') return {get outerHTML() { return html; }, set outerHTML(value) { html = String(value); }};
      if (selector === '[data-owner-value]') return field;
      return null;
    },
    addEventListener(type, fn) { if (type === 'click') handlers.push(fn); },
  };
  const mount = api.adminPersonOwnerMount(host, detail.person, {fetch, reload, initial});
  const press = async attrs => {
    const el = {getAttribute: name => attrs[name] ?? null};
    for (const fn of handlers) await fn({target: {closest: () => el}});
  };
  return {mount, press, field, get html() { return html; }};
}
let reloads = 0;
const attrs = (act, extra = {}) => ({'data-owner-act': act, ...extra});
const posts = type => h.log.requests.filter(([method, , body]) => method === 'POST' && body && body[type] !== undefined);
const dbState = () => JSON.stringify([rows(file, 'SELECT kind,id,revision FROM canonical_revision ORDER BY 1,2'), rows(file, 'SELECT COUNT(*) n FROM person_alias'), rows(file, 'SELECT COUNT(*) n FROM person_dimension')]);

const detail = await read();
assert.equal(detail.verdict, 'found');
assert.equal(detail.person.revision, rev(file, TA), 'the S4 detail carries the revision the editor pins');

// 1. the card: the editor is the only write control, offered on the canonical found card only
{
  const card = api.adminPersonDetailPanel({detail, films: [], shown: 0, next: null}, {kind: 'person', id: TA});
  assert.match(card, /data-owner-editor/);
  assert.match(card, /data-owner-act="prefer"/);
  assert.match(card, /data-owner-act="add_alias"/);
  assert.match(card, new RegExp('data-owner-act="reject" data-owner-record="' + TD + '" data-owner-scheme="imdb_nm"'));
  assert.doesNotMatch(card, /data-owner-act="reject"[^>]*letterboxd_person/, 'a native key row has no reject button');
  assert.match(card, new RegExp('data-owner-act="detach" data-owner-record="' + LA + '"'));
  assert.doesNotMatch(card, /<form|method=/i, 'the editor is plain buttons, no form submit');
  assert.doesNotMatch(card, /<button[^>]*>[^<]*(different|разн|Не тот же)/i, 'no standalone "different" button');
  assert.doesNotMatch(card, /ТОЛЬКО ЧТЕНИЕ/, 'the card no longer claims to be read-only');
  for (const [name, mutated] of [['redirected', {...detail, verdict: 'redirected', redirectedFrom: 'person:old/1'}], ['legacy', {...detail, authority: {mode: 'legacy', generation: 1}}], ['no revision', {...detail, person: {...detail.person, revision: undefined}}]]) {
    const html = api.adminPersonDetailPanel({detail: mutated, films: [], shown: 0, next: null}, {kind: 'person', id: TA});
    assert.doesNotMatch(html, /data-owner-editor/, name + ': no editor');
    assert.match(html, /ТОЛЬКО ЧТЕНИЕ/, name + ': read-only note');
  }
  const html = api.adminPersonOwnerEditor({...detail.person, personId: TA, revision: 7, externalIds: [{scheme: 'imdb_nm', value: '"><img src=x>', assertions: [{recordId: 'r"<b>', trusted: true, conflicting: false}]}], records: []}, {phase: 'idle', draft: {value: '"><script>'}});
  assert.doesNotMatch(html, /<img src=x>|<b>|<script>/, 'every value is escaped');
}

// 2. preview: nothing is written, nothing is confirmed, the confirm step is explicit
{
  const before = dbState();
  const ui = slotFor(detail);
  ui.field.value = 'Клинт Иствуд';
  await ui.press(attrs('prefer'));
  assert.equal(ui.mount.state.phase, 'preview');
  assert.match(ui.html, /data-owner-state="preview"/);
  assert.match(ui.html, /Клинт Иствуд/);
  assert.match(ui.html, /Ничего ещё не записано/);
  assert.match(ui.html, /data-owner-act="confirm"/);
  assert.equal(dbState(), before, 'the preview wrote nothing');
  assert.equal(posts('ownerConfirm').length, 0, 'no confirm is sent before the owner presses it');
  await ui.press(attrs('cancel'));
  assert.equal(ui.mount.state.phase, 'idle');
  assert.equal(posts('ownerConfirm').length, 0);
  await ui.press(attrs('confirm'));
  assert.equal(posts('ownerConfirm').length, 0, 'a confirm with no preview is ignored');
}

// 3. confirm: only with the digest of the shown preview; applied; the card is re-read
{
  const ui = slotFor(detail);
  ui.field.value = 'Клинт Иствуд';
  await ui.press(attrs('prefer'));
  const digest = ui.mount.state.preview.digest;
  reloads = 0;
  await ui.press(attrs('confirm'));
  const sent = posts('ownerConfirm');
  assert.equal(sent.length, 1);
  assert.equal(sent[0][2].ownerConfirm.digest, digest, 'the digest of the preview the owner saw');
  assert.deepEqual(sent[0][2].ownerConfirm.input.value, 'Клинт Иствуд');
  assert.equal(ui.mount.state.phase, 'result');
  assert.match(ui.html, /data-owner-result="applied"/);
  assert.equal(reloads, 1, 'the card is re-read from the server after an applied command');
  const fresh = await read();
  assert.deepEqual([fresh.person.name.value, fresh.person.name.tier], ['Клинт Иствуд', 'owner']);
  assert.ok(fresh.person.revision > detail.person.revision);
}

// 4. replay: the same command again (a second tab) is shown as a replay, not as a second write
{
  const ui = slotFor(detail);
  ui.field.value = 'Клинт Иствуд';
  await ui.press(attrs('prefer'));
  assert.equal(ui.mount.state.phase, 'refused', 'a stale card cannot preview');
  assert.match(ui.html, /data-owner-code="person_owner_decision_stale"/);
  assert.match(ui.html, /Перечитать карточку/, 'the stale state offers a re-read, never a retry');
  const current = await read();
  const again = slotFor(current);
  again.field.value = 'Клинт Иствуд';
  await again.press(attrs('prefer'));
  assert.match(again.html, /data-owner-code="person_owner_already_effective"/);
}

// 5. a digest that no longer matches (the Person moved between preview and confirm) is a typed refusal, nothing is written
{
  const current = await read();
  const ui = slotFor(current);
  ui.field.value = 'Вариант';
  await ui.press(attrs('add_alias'));
  assert.equal(ui.mount.state.phase, 'preview');
  const real = ui.mount.state.preview.digest;
  ui.mount.state.preview.digest = '0'.repeat(64);
  const before = dbState();
  await ui.press(attrs('confirm'));
  assert.match(ui.html, /data-owner-code="person_preview_digest_mismatch"/);
  assert.match(ui.html, /Ничего не записано/);
  assert.equal(dbState(), before);
  ui.mount.state.phase = 'preview'; ui.mount.state.preview.digest = real;
  await ui.press(attrs('confirm'));
  assert.match(ui.html, /data-owner-result="applied"/);
}

// 6. key row and detach previews state their consequences; the scope gate and a lost network are typed
{
  const current = await read();
  const ui = slotFor(current);
  await ui.press(attrs('reject', {'data-owner-record': TD, 'data-owner-scheme': 'imdb_nm', 'data-owner-key': IMDB}));
  assert.match(ui.html, /доверие 1→0, конфликт 0→1/);
  await ui.press(attrs('cancel'));
  await ui.press(attrs('detach', {'data-owner-record': LA}));
  assert.match(ui.html, /Новый человек person:h\//);
  assert.match(ui.html, /Перенаправления не создаются/);
  await ui.press(attrs('cancel'));
  h.control.scope = false;
  await ui.press(attrs('detach', {'data-owner-record': LA}));
  assert.match(ui.html, /data-owner-code="scope_off"/);
  h.control.scope = true;
  const offline = slotFor(current, {fetch: async () => { throw new Error('offline'); }});
  offline.field.value = 'Имя';
  await offline.press(attrs('prefer'));
  assert.match(offline.html, /data-owner-code="network"/, 'a lost preview is typed');
  assert.match(offline.html, /Перечитать карточку/);
  const down = ownerFailureHtml('network');
  assert.match(down, /Исход неизвестен/);
}
function ownerFailureHtml(code) { return api.adminPersonOwnerEditor(detail.person, {phase: 'refused', error: {code}}); }

// 7. every typed refusal has its own text; an unknown code is shown as itself and is never a success
for (const code of Object.keys(api.ADMIN_OWNER_REFUSAL_TEXT)) {
  const html = ownerFailureHtml(code);
  assert.match(html, new RegExp('data-owner-code="' + code + '"'));
  assert.match(html, /role="alert"/);
}
assert.match(ownerFailureHtml('something_new'), /Отказ: something_new/);
assert.match(api.adminPersonOwnerEditor(detail.person, {phase: 'refused', error: {code: 'film_person_fence'}}), /Состояние изменилось во время записи\. Ничего не записано/, 'an authority fence has its own text');
assert.match(api.adminPersonOwnerEditor(detail.person, {phase: 'refused', error: {code: 'person_owner_unit_bound', bound: {statements: 950, bytes: 1}}}), /950 операторов/);
for (const state of ['applied', 'replayed', 'noop', 'skipped']) assert.match(api.adminPersonOwnerEditor(detail.person, {phase: 'result', result: {state, commandId: 'oc-1'}}), new RegExp('data-owner-result="' + state + '"'));
assert.match(api.adminPersonOwnerEditor(detail.person, {phase: 'busy'}), /data-owner-state="busy"[\s\S]*disabled|disabled[\s\S]*data-owner-state="busy"/);

// 8. wiring: bundled, mounted by the page script, one POST helper, no GET or storage in the editor sources
{
  const page = fs.readFileSync('public/admin.js', 'utf8');
  assert.match(page, /adminPersonOwnerMount\(host, detail\.person/);
  assert.match(page, /reload: \(\) => adminRender\(\)/);
  const html = fs.readFileSync('public/admin.html', 'utf8');
  assert.doesNotMatch(html, /разные записи, и успех только после сверки/, 'the stale intro copy is gone');
  assert.match(html, /предпросмотр последствий, запись только после подтверждения/);
  for (const f of ['src/admin/person-owner-view.js', 'src/admin/person-owner-client.js', 'src/admin/person-merge-view.js', 'src/admin/person-merge-client.js']) assert.doesNotMatch(fs.readFileSync(f, 'utf8'), /localStorage|sessionStorage|caches\.|programme\.json|adminLoadSnapshot|XMLHttpRequest/, f);
  assert.doesNotMatch(fs.readFileSync('src/admin/person-owner-client.js', 'utf8'), /setTimeout|setInterval|retry/i, 'the controller never retries a write');
}
assert.equal(h.log.network, 0, 'no network');
console.log('admin-person-owner-page: ok');
