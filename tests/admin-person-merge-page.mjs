// AIR-982 S6b-2: the owner MERGE and UNDO UI. The REAL markup (src/admin/person-merge-view.js, src/admin/person-view.js) and the REAL controller (src/admin/person-merge-client.js) driven over the REAL Admin write route, the real orchestration and the real
// writers on scratch SQLite through a string-backed slot. Proves: the card carries the merge block on the canonical found card only; the search of the second Person inside the card; every state is its own visible state (ledger, preview with the exact effects,
// confirm step, applied, replayed, typed refusal, every one of the 12 undo_not_exact blockers, partial-failure progress with a retry of the SAME confirmation, unit bound, stale); nothing is POSTed to the confirm route before the owner presses it; every
// server value is escaped; no storage, no provider. MERGEUI_SOURCE_* points a source at a mutant (tests/admin-person-merge-mutation.mjs).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {mergeWorld, A1, B1, C1, rev, exec, rows, q, AT} from './support/person-merge-fixture.mjs';
import {ownerRouteHarness} from './support/person-owner-route-harness.mjs';
import {d1Standin} from './d1-standin.mjs';
import {personDetailVerdict, personFilmographyResponse} from '../src/person-detail-route.js';

const file = await mergeWorld({index: true});
const h = ownerRouteHarness(file);
const read = id => personDetailVerdict(h.env, encodeURIComponent(id));
const srcOf = name => process.env['MERGEUI_SOURCE_' + name] ?? 'src/admin/' + name.toLowerCase().replace('_', '-') + '.js';
const sources = ['src/admin/client.js', 'src/admin/person-name-client.js', 'src/admin/person-client.js', process.env.MERGEUI_SOURCE_PERSONVIEW ?? 'src/admin/person-view.js', 'src/admin/person-owner-view.js', 'src/admin/person-owner-client.js', process.env.MERGEUI_SOURCE_VIEW ?? 'src/admin/person-merge-view.js', process.env.MERGEUI_SOURCE_CLIENT ?? 'src/admin/person-merge-client.js'].map(f => fs.readFileSync(f, 'utf8')).join('\n');
void srcOf;
const escapeSource = fs.readFileSync('public/admin.js', 'utf8').match(/function adminEscape\(value\) \{[\s\S]*?\n\}/)[0];
const ctx = vm.createContext({console, URL, URLSearchParams, Promise, JSON, Object, Array, Number, String, Map, Set, encodeURIComponent, setTimeout, clearTimeout, AbortController});
vm.runInContext(escapeSource + '\nfunction adminUrl(state){return "/admin?id="+encodeURIComponent(state.id||"");}\n' + sources + '\nglobalThis.api={adminMergeWho,adminMergeDouble,adminMergeLedger,adminPersonMergeEditor,adminPersonMergeMount,adminPersonDetailPanel,adminPersonHit,adminMergeRefusalText,adminMergeBlockers,ADMIN_MERGE_BLOCKER_TEXT,ADMIN_MERGE_REFUSAL_TEXT,ADMIN_MERGE_RESULT_TEXT};', ctx);
const api = ctx.api;

// the controller's fetch: the S4 detail GET of the partner is served by the real detail route, the POSTs by the real write route
const gets = [];
const fetch = async (path, init = {}) => {
  const url = new URL(String(path), 'https://admin.test');
  if (url.pathname === '/api/admin/person-search') return {ok: true, status: 200, json: async () => ({contract: 'person-search/1', items: [A1, B1].map(personId => ({personId, name: 'Ann', roles: ['actor']})), next: null})};
  const films = url.pathname.match(/^\/api\/admin\/person-id\/(.+)\/filmography$/);
  if (films) { const body = await personFilmographyResponse(h.env, films[1], url.searchParams); return {ok: true, status: 200, json: async () => body}; }
  const m = url.pathname.match(/^\/api\/admin\/person-id\/(.+)$/);
  if (m && (init.method ?? 'GET') === 'GET') { gets.push(decodeURIComponent(m[1])); const body = await read(decodeURIComponent(m[1])); return {ok: true, status: 200, json: async () => body}; }
  return h.fetch(path, init);
};
let reloads = 0;
function slotFor(person, {initial = null} = {}) {
  let html = api.adminPersonMergeEditor(person, undefined);
  const handlers = [];
  const host = {
    querySelector(selector) {
      if (selector === '[data-merge-editor]') return {get outerHTML() { return html; }, set outerHTML(value) { html = String(value); }};
      return null;
    },
    addEventListener(type, fn) { if (type === 'click') handlers.push(fn); },
  };
  const mount = api.adminPersonMergeMount(host, person, {fetch, reload: async () => { reloads += 1; }, initial});
  const press = async attrs => { const el = {getAttribute: name => attrs[name] ?? null}; for (const fn of handlers) await fn({target: {closest: () => el}}); };
  const choose = partner => press({'data-merge-act': 'choose', 'data-merge-partner': partner});
  return {mount, press, choose, get html() { return html; }};
}
const settle = () => new Promise(resolve => setTimeout(resolve, 20));
const posts = type => h.log.requests.filter(([method, , body]) => method === 'POST' && body && body[type] !== undefined);
const dbState = () => JSON.stringify([rows(file, 'SELECT kind,id,revision FROM canonical_revision ORDER BY 1,2'), rows(file, 'SELECT COUNT(*) n FROM person_merge'), rows(file, 'SELECT COUNT(*) n FROM owner_review_entry')]);

const detail = await read(A1);
assert.equal(detail.verdict, 'found');

// 1. the card and the search row
{
  const card = api.adminPersonDetailPanel({detail, films: [], shown: 0, next: null}, {kind: 'person', id: A1});
  assert.match(card, /data-merge-editor/);
  assert.match(card, /Это дубль\? Объединить с…/);
  assert.doesNotMatch(card, /data-merge-query|data-merge-pick|<form|method=/i, 'the search of the second Person opens on the link only');
  assert.match(card, /data-merge-ledger="loading"/);
  for (const [name, mutated] of [['redirected', {...detail, verdict: 'redirected', redirectedFrom: 'person:old/1'}], ['legacy', {...detail, authority: {mode: 'legacy', generation: 1}}], ['no revision', {...detail, person: {...detail.person, revision: undefined}}]]) {
    assert.doesNotMatch(api.adminPersonDetailPanel({detail: mutated, films: [], shown: 0, next: null}, {kind: 'person', id: A1}), /data-merge-editor/, name + ': no merge block');
  }
  const hit = api.adminPersonHit({id: B1, name: 'Ann <b>X</b>', verdict: 'found', roles: [], canonicalPerson: true}, {kind: 'person', id: ''});
  assert.doesNotMatch(hit, /<b>X<\/b>|<button/, 'a row is one escaped line with no button');
}

// 2. merge by typed id: preview writes nothing, the confirm step is explicit, applied, reload, ledger
{
  const before = dbState();
  const ui = slotFor(detail.person);
  await settle();
  assert.match(ui.html, /data-merge-ledger="empty"/);
  await ui.choose(B1);
  assert.match(ui.html, /data-merge-state="preview"/);
  assert.match(ui.html, /Объединить (?!person:)[^?]+ и [^?]+\?/);
  assert.match(ui.html, /эта карточка останется/);
  assert.equal((ui.html.match(/class="pc-side"/g) || []).length, 2, 'photo and films of both People');
  assert.equal(posts('ownerConfirm').length, 0, 'nothing is confirmed by the preview');
  assert.equal(dbState(), before, 'the preview writes nothing');
  assert.deepEqual(gets, [B1, A1], 'the other Person is read through the detail route for its revision');
  await ui.press({'data-merge-act': 'cancel'});
  assert.doesNotMatch(ui.html, /data-merge-state="preview"/);
  assert.equal(posts('ownerConfirm').length, 0);
  await ui.choose(B1);
  const shown = ui.mount.state.preview;
  await ui.press({'data-merge-act': 'confirm'});
  assert.equal(posts('ownerConfirm').length, 1);
  assert.deepEqual(posts('ownerConfirm')[0][2].ownerConfirm.digest, shown.digest, 'only the digest of the preview the owner saw is sent');
  assert.match(ui.html, /data-merge-result="applied"/);
  assert.equal(reloads, 1, 'the card is re-read, never patched locally');
  assert.equal(rows(file, 'SELECT COUNT(*) n FROM person_merge')[0].n, 1);
  // the ledger of the re-read card, and the undo preview
  const reread = await read(A1);
  const ui2 = slotFor(reread.person);
  await settle();
  assert.match(ui2.html, /data-merge-ledger="ready"/);
  assert.match(ui2.html, /data-merge-act="undo"/);
  await ui2.press({'data-merge-act': 'undo', 'data-merge-id': 'owner:' + shown.commandId});
  assert.match(ui2.html, /data-merge-state="preview"/);
  assert.match(ui2.html, /Вернутся отдельно: /);
  await ui2.press({'data-merge-act': 'confirm'});
  assert.match(ui2.html, /data-merge-result="applied"/);
  assert.equal(rows(file, 'SELECT COUNT(*) n FROM person_redirect')[0].n, 0, 'the undo restored the ids');
}

// 3. the search of the second Person, redirected / unavailable partner, self, stale
{
  const fresh = await read(A1);
  const ui = slotFor(fresh.person);
  await settle();
  await ui.press({'data-merge-act': 'open'});
  assert.match(ui.html, /data-merge-query/);
  ui.mount.input({target: {closest: () => ({value: 'Ann'})}});
  await ui.mount.search();
  assert.equal(ui.mount.state.found.state, 'ready');
  assert.ok(ui.mount.state.found.rows.length > 0 && ui.mount.state.found.rows.every(row => row.id !== A1), 'the Person itself is not offered');
  await ui.press({'data-merge-act': 'close'});
  assert.doesNotMatch(ui.html, /data-merge-query/);
  for (const [partner, code] of [['person:nobody/zzz', 'partner_unavailable'], [A1, 'person_owner_input_invalid']]) {
    const slot = slotFor(fresh.person);
    await slot.choose(partner);
    assert.match(slot.html, new RegExp('data-merge-code="' + code + '"'), partner);
  }
  // stale: the other Person moved between the preview and the confirm
  const slot = slotFor(fresh.person);
  await slot.choose(B1);
  exec(file, `UPDATE canonical_revision SET revision=revision+1 WHERE kind='person' AND id=${q(B1)};`);
  const before = dbState();
  await slot.press({'data-merge-act': 'confirm'});
  assert.match(slot.html, /data-merge-code="person_owner_decision_stale"/);
  assert.equal(dbState(), before.replace(/\d+\]/, m => m), 'nothing was written by the refused confirm');
  assert.doesNotMatch(slot.html, /Повторить то же подтверждение/, 'a stale refusal is not retriable');
  assert.match(slot.html, /data-merge-act="reload"/);
}

// 3b. controller-level: the other Person needs a live revision; no preview is asked for a self-merge; a refusal drops the preview; blockers and progress reach the markup
{
  const fresh = await read(A1);
  const countBefore = posts('ownerPreview').length;
  const selfSlot = slotFor(fresh.person);
  await selfSlot.choose(A1);
  assert.equal(posts('ownerPreview').length, countBefore, 'a merge of a Person with itself asks the server for nothing');
  const real = fetch;
  const noRevision = async (path, init = {}) => { const m = String(path).match(/person-id\/(.+)$/); if (m && !init.method) { const body = await read(decodeURIComponent(m[1].split('?')[0])); return {ok: true, status: 200, json: async () => ({...body, person: {...body.person, revision: undefined}})}; } return real(path, init); };
  let html = api.adminPersonMergeEditor(fresh.person, undefined, {});
  const handlers = [];
  const host = {querySelector: sel => (sel === '[data-merge-editor]' ? {get outerHTML() { return html; }, set outerHTML(v) { html = String(v); }} : null), addEventListener: (t, fn) => handlers.push(fn)};
  const mount = api.adminPersonMergeMount(host, fresh.person, {fetch: noRevision, reload: async () => {}, pick: () => null});
  await settle();
  const press = async attrs => { const el = {getAttribute: name => attrs[name] ?? null}; for (const fn of handlers) await fn({target: {closest: () => el}}); };
  const before = posts('ownerPreview').length;
  await press({'data-merge-act': 'choose', 'data-merge-partner': B1});
  assert.match(html, /data-merge-code="partner_unavailable"/, 'a partner without a revision is not previewed');
  assert.equal(posts('ownerPreview').length, before);
  // a refused preview leaves no preview to confirm
  const ok = slotFor(fresh.person);
  await ok.choose(B1);
  assert.ok(ok.mount.state.preview);
  exec(file, `UPDATE canonical_revision SET revision=revision+1 WHERE kind='person' AND id=${q(B1)};`);
  await ok.press({'data-merge-act': 'confirm'});
  assert.ok(ok.mount.state.preview, 'a refused confirmation keeps the preview and its digest for the owner to retry or cancel');
    exec(file, `UPDATE canonical_revision SET revision=revision+1 WHERE kind='person' AND id=${q(A1)};`);
  await ok.choose(B1);
  assert.equal(ok.mount.state.preview, null, 'a refused preview leaves no preview to confirm');
  assert.equal(ok.mount.state.input, null);
  // a typed undo refusal reaches the markup through the real route: blockers travel
  const undo = slotFor((await read(A1)).person);
  await undo.press({'data-merge-act': 'undo', 'data-merge-id': 'owner:nope'});
  assert.match(undo.html, /data-merge-code="undo_not_exact"/);
  assert.match(undo.html, /data-merge-blocker="merge_missing"/, 'the blockers of the route answer are rendered');
  void mount;
}

// 3c. Russian plural of the undo preview
{
  const text = count => api.adminPersonMergeEditor(detail.person, {phase: 'preview', ledger: {state: 'ready', items: []}, preview: {action: 'undo', effects: {restored: Array.from({length: count}, (_, i) => ({personId: 'p' + i}))}}}, {});
  for (const [count, word] of [[2, 'человека'], [4, 'человека'], [5, 'человек'], [11, 'человек'], [12, 'человек'], [21, 'человек'], [22, 'человека']]) assert.match(text(count), new RegExp('Вернутся отдельно: ' + count + ' ' + word + '( с тем же именем[^<]*)?\\.'), String(count));
}

// 3d. who comes back, the date and time of a past merge, and the warning about other «same person» decisions
{
  const person = {personId: 'person:actor/kept', revision: 3, name: {value: 'Эбби Ли'}, aliases: [{value: 'Abbey Lee Kershaw', kind: 'name', recordId: 'person:director/abbey-lee'}]};
  const undo = api.adminPersonMergeEditor(person, {phase: 'preview', ledger: {state: 'ready', items: [{mergeId: 'owner:a', at: '2026-11-03T09:05:00Z', recordIds: ['person:director/abbey-lee']}, {mergeId: 'owner:b', at: '2026-11-03T18:40:00Z', recordIds: ['person:actor/other']}]},
    preview: {action: 'undo', effects: {restored: [{personId: 'x', recordIds: ['person:director/abbey-lee']}]}}});
  assert.match(undo, /Вернутся отдельно: «Abbey Lee Kershaw» \(режиссёр\)\./);
  assert.match(undo, /<li data-merge-id="owner:a"><time>03\.11\.2026<\/time><span>Объединён дубль «Abbey Lee Kershaw»<\/span><button [^>]*data-merge-act="undo" data-merge-id="owner:a">Отменить/);
  assert.match(undo, /<li data-merge-id="owner:b"><time>03\.11\.2026<\/time><span>Объединён дубль «Эбби Ли»<\/span>/, 'a merged Person without a spelling of its own has the name it shares');
  assert.ok(undo.indexOf('data-merge-id="owner:b"') < undo.indexOf('data-merge-id="owner:a"'), 'the newest first');
  const merge = foreignSame => api.adminPersonMergeEditor(person, {phase: 'preview', ledger: {state: 'ready', items: []}, sides: [], preview: {action: 'merge', effects: {foreignSame}}});
  assert.match(merge([['a', 'b']]), /data-merge-foreign>Есть и другие решения/);
  assert.doesNotMatch(merge([]), /data-merge-foreign/);
}

// 3e. AIR-1253: a nickname never names a merged Person. Joe Russo's duplicate shares both names with the card, so its only spellings of its own are TMDB's «also known as».
{
  const person = {personId: 'person:director/Joe Russo', revision: 2, name: {value: 'Джо Руссо'}, originalName: 'Джо Руссо', aliases: [{value: 'Gozie Agbo', kind: 'name', source: 'tmdb', type: 'aka', recordId: 'person:tmdb_director/19271'}, {value: 'The Russo Brothers', kind: 'name', source: 'tmdb', type: 'aka', recordId: 'person:tmdb_director/19271'}]};
  assert.equal(api.adminMergeWho(person, [['person:tmdb_director/19271']]), 'человек с тем же именем, что «Джо Руссо»');
  assert.equal(api.adminMergeDouble(person, ['person:tmdb_director/19271']), 'Джо Руссо');
  assert.doesNotMatch(api.adminMergeLedger({state: 'ready', items: [{mergeId: 'owner:r', at: '2026-12-28T10:00:00Z', recordIds: ['person:tmdb_director/19271']}]}, person), /Gozie|Russo Brothers/);
}

// 3f. the name rows of the journal come from the stored moments of the aliases; a replaced name is paired with the new one only when both were stored at once.
{
  const at = '2026-12-28T09:00:00.000Z';
  const person = {personId: 'p', name: {value: 'Джо Руссо'}, aliases: [{value: 'Джо Руссо', preferred: true, namedAt: at}, {value: 'Джозеф Руссо', previousAt: at, addedAt: '2026-12-27T09:00:00.000Z'}]};
  const html = api.adminMergeLedger({state: 'ready', items: []}, person);
  assert.match(html, /<time>28\.12\.2026<\/time><span>Имя: Джозеф Руссо → Джо Руссо<\/span><\/li><li><time>27\.12\.2026<\/time><span>Добавлено имя «Джозеф Руссо»<\/span>/);
  const apart = {...person, aliases: [person.aliases[0], {value: 'Джозеф Руссо', previousAt: '2026-12-01T00:00:00.000Z'}]};
  assert.match(api.adminMergeLedger({state: 'ready', items: []}, apart), /<span>Имя: Джо Руссо<\/span>/);
  assert.match(api.adminMergeLedger({state: 'ready', items: []}, {personId: 'p', aliases: []}), /data-merge-ledger="empty" hidden><\/section>/);
}

// 4. every typed refusal is a text; the 12 undo_not_exact blockers are each their own typed state; an unknown code is shown as the code
{
  for (const code of Object.keys(api.ADMIN_MERGE_REFUSAL_TEXT)) assert.ok(api.ADMIN_MERGE_REFUSAL_TEXT[code].length > 10, code);
  const codes = ['merge_missing', 'not_a_merge', 'already_reverted', 'survivor_mismatch', 'survivor_redirected', 'member_moved', 'later_operation', 'restored_id_state', 'fact_spans_groups', 'redirect_not_derivable', 'separate_differs', 'restore_set_differs'];
  assert.deepEqual(Object.keys(api.ADMIN_MERGE_BLOCKER_TEXT).sort(), [...codes].sort(), 'one text per blocker code of the refusal set');
  const html = api.adminPersonMergeEditor(detail.person, {phase: 'refused', ledger: {state: 'ready', items: []}, error: {code: 'undo_not_exact', status: 409, blockers: codes.map(code => ({code, from: 'person:x', reason: code === 'redirect_not_derivable' ? 'absent' : undefined}))}}, {pick: null});
  for (const code of codes) assert.match(html, new RegExp('data-merge-blocker="' + code + '"'), code);
  assert.match(html, /role="alert"/);
  assert.doesNotMatch(html, /Повторить то же подтверждение/, 'a blocker is not retriable');
  assert.match(api.adminPersonMergeEditor(detail.person, {phase: 'refused', ledger: {state: 'ready', items: []}, error: {code: 'mystery_code', status: 500}}, {}), /Не получилось\. Больше ничего не записано/);
  // the retriable refusals offer the same confirmation again, with their progress
  const retry = api.adminPersonMergeEditor(detail.person, {phase: 'refused', input: {a: 1}, preview: {digest: 'd'.repeat(64)}, ledger: {state: 'ready', items: []}, error: {code: 'person_owner_registration_version_conflict', status: 409, progress: {evidenceWritten: true, decisionRegistered: false, evidenceRemoved: false}}}, {});
  assert.match(retry, /Повторить то же подтверждение/);
  assert.match(retry, /для этого слияния сохранено/);
  const bound = api.adminPersonMergeEditor(detail.person, {phase: 'refused', ledger: {state: 'ready', items: []}, error: {code: 'person_owner_unit_bound', status: 409, bound: {statements: 999, bytes: 1234, limit: {statements: 890, bytes: 900000}}}}, {});
  assert.match(bound, /Слияние слишком большое/);
}

// 5. the partial failure through the REAL controller and route: the retry re-sends the SAME confirmation and completes
{
  const world = await mergeWorld({index: true});
  const hh = ownerRouteHarness(world);
  const fetchOf = async (path, init = {}) => {
    const url = new URL(String(path), 'https://admin.test');
    const m = url.pathname.match(/^\/api\/admin\/person-id\/(.+)$/);
    if (m) { const body = await personDetailVerdict(hh.env, m[1]); return {ok: true, status: 200, json: async () => body}; }
    return hh.fetch(path, init);
  };
  const person = (await personDetailVerdict(hh.env, encodeURIComponent(A1))).person;
  let html = api.adminPersonMergeEditor(person, undefined, {});
  const handlers = [];
  const host = {querySelector: s => (s === '[data-merge-editor]' ? {get outerHTML() { return html; }, set outerHTML(v) { html = String(v); }} : null), addEventListener: (t, fn) => handlers.push(fn)};
  const mount = api.adminPersonMergeMount(host, person, {fetch: fetchOf, reload: async () => {}, pick: () => null});
  const press = async attrs => { const el = {getAttribute: name => attrs[name] ?? null}; for (const fn of handlers) await fn({target: {closest: () => el}}); };
  await settle();
  await press({'data-merge-act': 'choose', 'data-merge-partner': B1});
  const digest = mount.state.preview.digest;
  let seen = 0;
  const real = hh.env.DB;
  hh.env.DB = d1Standin(world, {onBatch: async list => { if (!list.some(item => /owner_review/.test(item.text))) return; seen += 1; if (seen === 2) exec(world, "UPDATE owner_review_authority SET writes='held' WHERE id=1;"); }});
  await press({'data-merge-act': 'confirm'});
  hh.env.DB = real;
  exec(world, "UPDATE owner_review_authority SET writes='open' WHERE id=1;");
  assert.match(html, /data-merge-code="person_owner_registration_version_conflict"/);
  assert.match(html, /для этого слияния сохранено/);
  assert.match(html, /Повторить то же подтверждение/);
  assert.equal(rows(world, 'SELECT COUNT(*) n FROM person_merge')[0].n, 0);
  await press({'data-merge-act': 'confirm'});
  assert.match(html, /data-merge-result="applied"/, 'the retry with the same confirmation completes');
  const sent = hh.log.requests.filter(([method, , body]) => method === 'POST' && body && body.ownerConfirm);
  assert.equal(sent.length, 2);
  assert.equal(sent[0][2].ownerConfirm.digest, digest);
  assert.equal(sent[1][2].ownerConfirm.digest, digest, 'both attempts carry the original digest');
  assert.equal(rows(world, 'SELECT COUNT(*) n FROM person_merge')[0].n, 1);
}

// 6. escaping: every server value that reaches the markup is escaped
{
  const evil = '"><img src=x onerror=alert(1)>';
  const html = api.adminPersonMergeEditor({personId: 'person:x/<b>', revision: 3}, {phase: 'preview', ledger: {state: 'ready', items: [{mergeId: evil, basis: evil, at: evil, retired: [evil], recordIds: [evil]}]}, open: true, query: evil, input: {personIds: [evil, evil]}, sides: [{id: evil, name: evil, original: evil + 'x', roles: [evil], portrait: null, films: [{title: evil, year: evil}]}, {id: evil, name: evil, original: null, roles: [], portrait: null, films: []}], preview: {action: 'merge', digest: 'a'.repeat(64), bound: {state: 'checked', units: 2, statements: 3, limit: {statements: 890}}, effects: {survivor: evil, retired: [evil], movedRecords: [{recordId: evil, fromPerson: evil}], movedKeyRows: [{scheme: evil, value: evil, recordId: evil}], redirects: {written: [{from: evil, to: evil}], repointed: []}, evidence: {links: [[evil, evil]], alreadyStored: []}}}});
  const found = api.adminPersonMergeEditor({personId: 'p', revision: 1}, {phase: 'idle', open: true, query: evil, found: {state: 'ready', rows: [{id: evil, name: evil, originalName: evil, roles: [evil]}]}, ledger: {state: 'ready', items: []}});
  assert.doesNotMatch(found, /<img/);
  assert.doesNotMatch(html, /<img|"[^"]*"\sonerror=|<b>person/, 'no raw markup from a server value');
  const refused = api.adminPersonMergeEditor({personId: 'p', revision: 1}, {phase: 'refused', ledger: {state: 'error', code: evil}, error: {code: evil, status: 409, blockers: [{code: evil, from: evil, recordId: evil, reason: evil}], conflict: [[evil, evil]], progress: {evidenceWritten: true}}}, {});
  assert.doesNotMatch(refused, /<img/); assert.match(refused, /&lt;img/);
}

// 7. no storage, no provider, no snapshot
for (const f of ['src/admin/person-merge-view.js', 'src/admin/person-merge-client.js']) assert.doesNotMatch(fs.readFileSync(f, 'utf8'), /localStorage|sessionStorage|caches\.|programme\.json|adminLoadSnapshot|XMLHttpRequest|navigator\.sendBeacon|\beval\(|new Function/);
assert.equal(h.log.network, 0);
const wired = fs.readFileSync('public/admin.js', 'utf8');
assert.match(wired, /adminMountMergeEditor\(host, adminLive\.personFilms\)/);
assert.doesNotMatch(wired, /adminMergePick/);
console.log('admin-person-merge-page: ok');
