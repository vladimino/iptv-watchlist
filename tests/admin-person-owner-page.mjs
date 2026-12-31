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
vm.runInContext(escapeSource + '\nfunction adminUrl(state){return "/admin?id="+encodeURIComponent(state.id||"");}\n' + sources + '\nglobalThis.api={adminPersonOwnerEditor,adminPersonOwnerMount,adminPersonDetailPanel,adminSavePersonName,adminOwnerRefusalText,ADMIN_OWNER_REFUSAL_TEXT,ADMIN_OWNER_RESULT_TEXT};', ctx);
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

// 1. the card: the name is the only owner edit (ADR 0296 decision 7), offered on the canonical found card only
{
  const card = api.adminPersonDetailPanel({detail, films: [], shown: 0, next: null}, {kind: 'person', id: TA});
  assert.match(card, /data-owner-editor/);
  assert.match(card, /data-owner-act="add"/);
  assert.doesNotMatch(card, /data-owner-act="(prefer|add_alias|reject|reverse|detach)"|Отделить|Отклонить|Предпросмотр|Связи|IMDb/i, 'no key, record, variant or technical control');
  assert.doesNotMatch(card, /<form|method=/i);
  assert.doesNotMatch(card, /Здесь ничего изменить нельзя/);
  for (const [name, mutated] of [['redirected', {...detail, verdict: 'redirected', redirectedFrom: 'person:old/1'}], ['legacy', {...detail, authority: {mode: 'legacy', generation: 1}}], ['no revision', {...detail, person: {...detail.person, revision: undefined}}]]) {
    const html = api.adminPersonDetailPanel({detail: mutated, films: [], shown: 0, next: null}, {kind: 'person', id: TA});
    assert.doesNotMatch(html, /data-owner-editor/, name + ': no editor');
    assert.match(html, /Здесь ничего изменить нельзя/, name + ': read-only note');
  }
  assert.doesNotMatch(api.adminPersonOwnerEditor(detail.person, {phase: 'idle', draft: {value: '"><script>'}}), /<script>/, 'the value is escaped');
  // an original kept in Russian is never shown as the original when a Latin name is on record, and not at all without one
  const russian = {...detail, person: {...detail.person, name: {value: 'Эбби Ли Кершоу', tier: 'owner'}, originalName: 'Эбби Ли', aliases: [{value: 'Эбби Ли', kind: 'name'}, {value: 'Abbey Lee', kind: 'name'}]}};
  assert.match(api.adminPersonDetailPanel({detail: russian, films: [], shown: 0, next: null}, {kind: 'person', id: TA}), /<p class="pc-original" data-person-original>Abbey Lee<\/p>/);
  assert.doesNotMatch(api.adminPersonDetailPanel({detail: {...russian, person: {...russian.person, aliases: []}}, films: [], shown: 0, next: null}, {kind: 'person', id: TA}), /class="pc-original" data-person-original>/);
}

// Other Russian names (accepted, stored as Russian or added by the owner; never guessed by script) are listed read-only under the field, each with «Сделать главным».
{
  const person = {...detail.person, name: {value: 'Эбби Ли'}, aliases: [{value: 'Эбби Ли', kind: 'name', accepted: true}, {value: 'Эбби Ли Кершоу', kind: 'name', accepted: true, source: 'tmdb'}, {value: 'Эбби Кершо', kind: 'name', source: 'owner', language: null, accepted: false}, {value: 'Еббі Лі', kind: 'name'}, {value: 'Abbey Lee', kind: 'name'}]};
  const html = api.adminPersonOwnerEditor(person, {phase: 'idle'});
  assert.match(html, /<h2 id="admin-detail-title" tabindex="-1">Эбби Ли<\/h2>/, 'the main name heads the list');
  assert.match(html, /data-owner-value value=""/, 'the field is empty');
  assert.match(html, /data-owner-variant="Эбби Ли Кершоу"[^>]*title="Сделать главным"[^>]*>.*?<\/button><span class="fc-name">Эбби Ли Кершоу<\/span><small>TMDB<\/small>/);
  assert.match(html, /<span class="fc-name">Эбби Кершо<\/span><small>добавлен тобой<\/small>/);
  assert.match(html, /<div class="pc-field fc-add" hidden>/, 'the field waits for «+ Добавить имя»');
  // «Другие написания»: the TMDB spellings already on the card that are not in the list of names, closed until pressed.
  const spelt = {...person, aliases: [...person.aliases, {value: 'Abbey Lee Kershaw', kind: 'name', source: 'tmdb'}]};
  assert.match(api.adminPersonOwnerEditor(spelt, {phase: 'idle'}), /aria-expanded="false">Другие написания<\/button>.*<ul class="fc-all pj-all" data-person-spellings-list hidden><li>Abbey Lee Kershaw<\/li><\/ul>/);
  assert.match(api.adminPersonOwnerEditor(spelt, {phase: 'idle', spellings: true}), /data-person-spellings-list><li>/);
  assert.doesNotMatch(html, /data-owner-variant="(Эбби Ли|Еббі Лі|Abbey Lee)"/);
}

// 2. an empty name asks the server for nothing; a lost preview writes nothing and says so
{
  const ui = slotFor(detail);
  ui.field.value = '   ';
  await ui.press(attrs('add'));
  assert.equal(ui.mount.state.phase, 'refused');
  assert.equal(posts('ownerPreview').length, 0);
  const offline = slotFor(detail, {fetch: async () => { throw new Error('offline'); }});
  offline.field.value = 'Имя';
  await offline.press(attrs('add'));
  assert.match(offline.html, /data-owner-code="preview_network"/);
  assert.match(offline.html, /Имя не записано/);
}

// 3. one press: preview, then confirm with that preview's digest; applied; the card is re-read
{
  const ui = slotFor(detail);
  ui.field.value = 'Клинт Иствуд';
  const before = dbState();
  reloads = 0;
  await ui.press(attrs('add'));
  assert.equal(posts('ownerPreview').length, 1);
  const sent = posts('ownerConfirm');
  assert.equal(sent.length, 1);
  assert.match(sent[0][2].ownerConfirm.digest, /^[0-9a-f]{64}$/);
  assert.equal(sent[0][2].ownerConfirm.input.value, 'Клинт Иствуд');
  assert.notEqual(dbState(), before);
  assert.match(ui.html, /data-owner-result="applied"/);
  assert.equal(reloads, 1, 'the card is re-read from the server after an applied command');
  const fresh = await read();
  assert.deepEqual([fresh.person.name.value, fresh.person.name.tier], ['Клинт Иствуд', 'owner']);
}

// 4. a stale card is refused in words, nothing is confirmed, and a re-read is offered
{
  const count = posts('ownerConfirm').length;
  const ui = slotFor(detail);
  ui.field.value = 'Другое имя';
  await ui.press(attrs('add'));
  assert.match(ui.html, /data-owner-code="person_owner_decision_stale"/);
  assert.match(ui.html, /data-owner-act="reload"/);
  assert.equal(posts('ownerConfirm').length, count);
}

// 4b. a late answer never paints over the card of another Person, and a failure is still told
{
  let html = '<other card>';
  const lost = [];
  const other = {querySelector: selector => (selector === '[data-owner-editor]' ? {getAttribute: () => 'person:other', get outerHTML() { return html; }, set outerHTML(value) { html = value; }} : selector === '[data-owner-value]' ? {value: 'Имя'} : null), addEventListener() {}};
  const mount = api.adminPersonOwnerMount(other, detail.person, {fetch: async () => { throw new Error('offline'); }, lost: text => lost.push(text)});
  await mount.click({target: {closest: () => ({getAttribute: () => 'add'})}});
  assert.equal(html, '<other card>');
  assert.match(lost[0], /Имя не записано/);
}

// 4c. the next save waits for the re-read after the previous one, so it pins the new revision
{
  const person = {personId: 'person:x/1', revision: 1};
  const sent = [];
  let finish;
  const answer = body => ({ok: true, status: 200, json: async () => body});
  const fetch = async (_path, init) => { const body = JSON.parse(init.body); if (body.ownerPreview) { sent.push(body.ownerPreview.revision); return answer({ok: true, preview: {digest: 'd'}}); } return answer({ok: true, result: {state: 'applied'}}); };
  const quiet = {querySelector: selector => (selector === '[data-owner-value]' ? {value: 'Имя'} : null), addEventListener() {}};
  const mount = api.adminPersonOwnerMount(quiet, person, {fetch, saved: () => new Promise(resolve => { finish = () => { person.revision = 2; resolve(); }; })});
  const press = () => mount.click({target: {closest: () => ({getAttribute: () => 'add'})}});
  const first = press();
  await new Promise(resolve => setTimeout(resolve, 20));
  const second = press();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(sent, [1]);
  finish();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(sent, [1, 2]);
  finish();
  await Promise.all([first, second]);
}

// 5. a confirm without a clear answer is an UNKNOWN outcome, sent once; the scope gate is typed
{
  const current = await read();
  let confirms = 0;
  const lost = slotFor(current, {fetch: async (path, init) => { if (String(init?.body).includes('ownerConfirm')) { confirms += 1; throw new Error('lost'); } return h.fetch(path, init); }});
  lost.field.value = 'Третье имя';
  await lost.press(attrs('add'));
  assert.equal(lost.mount.state.phase, 'unknown');
  assert.match(lost.html, /неизвестно, записалось ли имя/);
  assert.match(lost.html, /data-owner-act="reload"/);
  assert.equal(confirms, 1, 'the write is never repeated');
  h.control.scope = false;
  const off = slotFor(current);
  off.field.value = 'Четвёртое';
  await off.press(attrs('add'));
  assert.match(off.html, /data-owner-code="scope_off"/);
  h.control.scope = true;
}
// 6. with a name on the card «Добавить» records a variant: the name stays, the field empties; «Сделать главным» switches it and keeps the previous one
{
  const current = await read();
  const name = current.person.name.value;
  const ui = slotFor(current);
  ui.field.value = 'Клинтон Иствуд';
  await ui.press(attrs('add'));
  assert.match(ui.html, /data-owner-result="added"/);
  assert.equal(posts('ownerConfirm').at(-1)[2].ownerConfirm.input.action, 'add_alias');
  const added = await read();
  assert.equal(added.person.name.value, name);
  assert.match(api.adminPersonOwnerEditor(added.person, {phase: 'idle'}), /<span class="fc-name">Клинтон Иствуд<\/span><small>добавлен тобой<\/small>/);
  const again = slotFor(added);
  again.field.value = 'Клинтон Иствуд';
  await again.press(attrs('add'));
  assert.match(again.html, /data-owner-result="listed"/);
  const same = slotFor(added);
  same.field.value = name;
  const count = posts('ownerPreview').length;
  await same.press(attrs('add'));
  assert.match(same.html, /data-owner-result="current"/);
  assert.equal(posts('ownerPreview').length, count);
  const switching = slotFor(added);
  await switching.press({'data-owner-variant': 'Клинтон Иствуд'});
  assert.equal(posts('ownerConfirm').at(-1)[2].ownerConfirm.input.action, 'prefer');
  const switched = await read();
  assert.equal(switched.person.name.value, 'Клинтон Иствуд');
  assert.ok(api.adminPersonOwnerEditor(switched.person, {phase: 'idle'}).includes('data-owner-variant="' + name + '"'), 'the previous name stays to switch back to');
  // AIR-1253: the journal of the card proves the switch from what the writer stored.
  const main = switched.person.aliases.find(item => item.preferred);
  assert.ok(main.namedAt);
  assert.equal(switched.person.aliases.find(item => item.value === name).previousAt, main.namedAt, 'the replaced name is stored at the moment the new one is set');
}

// 7. a second «Добавить» while the card is being read again waits for it: the first name became the main one, so the second is a variant
{
  const person = {...detail.person, name: null, aliases: []};
  const sent = [];
  const fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    if (body.ownerPreview) sent.push(body.ownerPreview.action);
    return {ok: true, status: 200, json: async () => ({ok: true, preview: {digest: 'd'}, result: {state: 'applied'}})};
  };
  let read;
  const handlers = [], field = {value: ''};
  const host = {querySelector: selector => (selector === '[data-owner-value]' ? field : null), addEventListener(type, fn) { if (type === 'click') handlers.push(fn); }};
  api.adminPersonOwnerMount(host, person, {fetch, saved: () => new Promise(resolve => { read = () => { person.name = {value: 'Первое'}; resolve(); }; })});
  const press = () => handlers[0]({target: {closest: () => ({getAttribute: () => 'add'})}});
  field.value = 'Первое';
  const first = press();
  while (!read) await new Promise(resolve => setTimeout(resolve, 0));
  field.value = 'Второе';
  const second = press();
  read();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(sent, ['prefer', 'add_alias']);
  read();
  await Promise.all([first, second]);
}

// 7b. AIR-1320: the pencil and «×» stand on the owner's main name and variants only; «×» deletes, the pencil opens the field with the text and «Сохранить» replaces it
{
  const person = {personId: 'person:x/2', revision: 1, name: {value: 'тест', tier: 'owner'}, aliases: [{value: 'Мой вариант', source: 'owner', removable: true}, {value: 'Из TMDB', source: 'tmdb', accepted: true}]};
  const html = api.adminPersonOwnerEditor(person, {phase: 'idle'});
  assert.deepEqual([...html.matchAll(/data-owner-(?:edit|remove)="([^"]*)"/g)].map(match => match[1]), ['тест', 'тест', 'Мой вариант', 'Мой вариант']);
  assert.doesNotMatch(api.adminPersonOwnerEditor({...person, name: {value: 'Из TMDB', tier: 'external'}, aliases: []}, {phase: 'idle'}), /data-owner-(edit|remove)=/);
  const sent = [];
  const fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    if (body.ownerPreview) sent.push(body.ownerPreview);
    return {ok: true, status: 200, json: async () => ({ok: true, preview: {digest: 'd'}, result: {state: 'applied'}})};
  };
  const field = {value: ''}, saved = [];
  const host = {querySelector: selector => (selector === '[data-owner-value]' ? field : null), addEventListener() {}};
  const mount = api.adminPersonOwnerMount(host, person, {fetch, saved: (outcome, untouched, action, edited) => saved.push([action, edited])});
  const press = attributes => mount.click({target: {closest: selector => (Object.keys(attributes).some(name => selector === '[' + name + ']') ? {getAttribute: name => attributes[name] ?? null} : null)}});
  await press({'data-owner-remove': 'Мой вариант'});
  assert.deepEqual(sent.at(-1), {action: 'remove_name', personId: 'person:x/2', revision: 1, value: 'Мой вариант'});
  assert.equal(mount.state.result.state, 'removed');
  for (const [old, action] of [['тест', 'prefer'], ['Мой вариант', 'add_alias']]) {
    await press({'data-owner-edit': old});
    assert.equal(mount.state.editing, old);
    assert.match(api.adminPersonOwnerEditor(person, mount.state), />Сохранить<\/button>.*data-owner-act="cancel"/);
    field.value = 'Новое';
    await press({'data-owner-act': 'add'});
    assert.deepEqual(sent.at(-1), {action, personId: 'person:x/2', revision: 1, value: 'Новое', replaces: old});
    assert.equal(mount.state.editing, '');
    field.value = '';
  }
  assert.deepEqual(saved, [['remove_name', false], ['prefer', true], ['add_alias', true]]);
}

// «Добавить» is off while the field is empty
assert.match(api.adminPersonOwnerEditor(detail.person, {phase: 'idle'}), /data-owner-act="add" disabled>/);
assert.match(api.adminPersonOwnerEditor(detail.person, {phase: 'idle', draft: {value: 'Имя'}}), /data-owner-act="add">/);

// 8. with the search index open: the replaced name is already a legacy alias without provenance; the mark is written on it and the index fence holds
{
  const world = await ownerWorld({index: true});
  const other = ownerRouteHarness(world);
  const {sqliteSync} = await import('./sqlite-session.mjs');
  const card = () => personDetailVerdict(other.env, encodeURIComponent(TA));
  const prefer = async value => assert.equal((await api.adminSavePersonName((await card()).person, value, {fetch: other.fetch})).state, 'saved');
  await prefer('Первое Имя');
  const carrier = rows(world, "SELECT person_id FROM person_dimension WHERE dimension='localization' AND value='Первое Имя'")[0].person_id;
  assert.equal(sqliteSync(['-bail', world], {input: `INSERT INTO person_alias (person_id,kind,value,provenance_json) VALUES ('${carrier}','name','Первое Имя',NULL);`, encoding: 'utf8'}).status, 0);
  await prefer('Второе Имя');
  assert.match(api.adminPersonOwnerEditor((await card()).person, {phase: 'idle'}), /<span class="fc-name">Первое Имя<\/span><small>было раньше<\/small>/);
  assert.match(rows(world, "SELECT provenance_json FROM person_alias WHERE value='Первое Имя'")[0].provenance_json, /"source":"previous"/);
}

function ownerFailureHtml(code) { return api.adminPersonOwnerEditor(detail.person, {phase: 'refused', error: {code}}); }

// 7. every typed refusal has its own text; an unknown code is shown as itself and is never a success
for (const code of Object.keys(api.ADMIN_OWNER_REFUSAL_TEXT)) {
  const html = ownerFailureHtml(code);
  assert.match(html, new RegExp('data-owner-code="' + code + '"'));
  assert.match(html, /role="alert"/);
}
assert.match(ownerFailureHtml('something_new'), /Не получилось\. Ничего не записано/);
assert.doesNotMatch(ownerFailureHtml('something_new').replace(/data-owner-code="[^"]*"/, ''), /something_new/);
assert.match(api.adminPersonOwnerEditor(detail.person, {phase: 'refused', error: {code: 'film_person_fence'}}), /Состояние изменилось во время записи\. Ничего не записано/, 'an authority fence has its own text');
assert.match(api.adminPersonOwnerEditor(detail.person, {phase: 'refused', error: {code: 'person_owner_unit_bound', bound: {statements: 950, bytes: 1}}}), /Слишком большое изменение за один раз/);
for (const state of ['applied', 'replayed', 'noop']) assert.match(api.adminPersonOwnerEditor(detail.person, {phase: 'result', result: {state, commandId: 'oc-1'}}), new RegExp('data-owner-result="' + state + '"'));
assert.match(api.adminPersonOwnerEditor(detail.person, {phase: 'busy'}), /disabled[\s\S]*data-owner-state="busy"/);

// 8. wiring: bundled, mounted by the page script, one POST helper, no GET or storage in the editor sources
{
  const page = fs.readFileSync('public/admin.js', 'utf8');
  assert.match(page, /adminPersonOwnerMount\(host, detail\.person/);
  assert.match(page, /reload: \(\) => adminRender\(\)/);
  assert.match(page, /saved: \(outcome, untouched, action, edited\) => adminNameSaved\(/);
  for (const f of ['src/admin/person-owner-view.js', 'src/admin/person-owner-client.js', 'src/admin/person-merge-view.js', 'src/admin/person-merge-client.js']) assert.doesNotMatch(fs.readFileSync(f, 'utf8'), /localStorage|sessionStorage|caches\.|programme\.json|adminLoadSnapshot|XMLHttpRequest/, f);
  assert.doesNotMatch(fs.readFileSync('src/admin/person-owner-client.js', 'utf8'), /setTimeout|setInterval|retry/i, 'the controller never retries a write');
}
assert.equal(h.log.network, 0, 'no network');
console.log('admin-person-owner-page: ok');
