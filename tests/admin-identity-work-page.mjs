// The unified identity queue on its own page /admin/identity (read-only): static boundary, the pure view (escaping, wording, no Film link without proof,
// coverage labelled as an estimate) and the controller over a DOM stand-in (first page, show more by cursor, stale keeps rows,
// error, reset). Real browser checks at 1280 and 390 px are a written report in the PR, not a test.
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import {bundleAdmin} from '../src/admin/bundle.js';

const html = fs.readFileSync('public/admin-identity.html', 'utf8');
const limboHtml = fs.readFileSync('public/admin-limbo.html', 'utf8');
const css = fs.readFileSync('public/admin.css', 'utf8');
const build = fs.readFileSync('build.mjs', 'utf8');
const files = {client: 'src/admin/client.js', iwClient: 'src/admin/identity-work-client.js', view: 'src/admin/identity-work-view.js', controller: 'public/admin-identity-work.js'};
const text = Object.fromEntries(Object.entries(files).map(([name, file]) => [name, fs.readFileSync(file, 'utf8')]));

// ---- static boundary ----
for (const id of ['iw-section', 'iw-form', 'iw-type', 'iw-disposition', 'iw-q', 'iw-include', 'iw-reset', 'iw-refresh', 'iw-loading', 'iw-error', 'iw-error-text', 'iw-retry', 'iw-stale', 'iw-reload', 'iw-verdict', 'iw-coverage', 'iw-coverage-body', 'iw-empty', 'iw-empty-text', 'iw-results', 'iw-more']) assert.match(html, new RegExp(`id="${id}"`), id);
assert.match(html, /<h1>Единая очередь идентификации<\/h1>/, 'its own page, with its own H1');
assert.match(html, /<a href="\/admin\/identity" aria-current="page" data-return-carry>Идентификация<\/a>/, 'its own tab is the current one');
assert.ok(html.indexOf('<a href="/admin/limb" data-return-carry>Лимб</a><a href="/admin/identity"') > 0 && html.indexOf('data-return-carry>Идентификация</a><a href="/admin/posters"') > 0, 'the tab sits between Лимб and Постеры');
assert.match(html, /<script src="\/admin-identity\.js"><\/script>/); assert.doesNotMatch(html, /admin-limbo\.js/, 'the Limbo script is not loaded here');
assert.ok(!limboHtml.includes('iw-section') && !limboHtml.includes('id="iw-') && !limboHtml.includes('Единая очередь идентификации'), 'the Limbo page no longer holds the identity queue');
assert.doesNotMatch(html, /id="limbo-/, 'and this page holds nothing of the Limbo queue');
assert.doesNotMatch(html, /<details[^>]*\bopen\b/, 'panels stay closed');
assert.match(html, /<label class="limbo-field iw-q-field" for="iw-q">/);
assert.match(html, /Только чтение: ничего не запускается и не меняется/);
for (const [name, source] of Object.entries(text).filter(([name]) => name !== 'client')) {
  assert.doesNotMatch(source, /method\s*:\s*['"](?:POST|PUT|PATCH|DELETE)|XMLHttpRequest|sendBeacon|localStorage|sessionStorage|document\.cookie|\bfetch\(/i, name + ' only reads through adminCall and stores nothing');
}
assert.deepEqual([...text.iwClient.matchAll(/adminCall\('([^']+)'/g)].map(match => match[1]), ['/identity-work'], 'the only route is identity-work');
assert.match(build, /assets\['\/admin\/identity'\]=\{body:fs\.readFileSync\('public\/admin-identity\.html'/, 'the page is registered');
assert.match(build, /assets\['\/admin-identity\.js'\]=\{body:bundleAdmin\(\[fs\.readFileSync\('src\/admin\/client\.js','utf8'\),fs\.readFileSync\('src\/admin\/identity-work-client\.js','utf8'\),fs\.readFileSync\('src\/admin\/identity-work-view\.js','utf8'\),fs\.readFileSync\('public\/admin-identity-work\.js','utf8'\)\]\)/, 'its own bundle: client, identity client, view, controller');
const limboBundle = build.slice(build.indexOf("assets['/admin-limbo.js']"), build.indexOf("assets['/admin/identity']"));
assert.ok(!/identity-work|admin-identity/.test(limboBundle.replace(/\/\/[^\n]*/g, '')), 'the Limbo bundle holds no identity file: the two pages never share a bundle');
assert.match(css, /\.iw-more\[hidden\]/, 'the show-more button honours hidden despite display:block of .admin-more');

// ---- bundle in one scope, as the page runs it ----
const bundle = bundleAdmin([text.client, text.iwClient, text.view]);
function loadView() {
  const context = vm.createContext({URLSearchParams, Intl, Date, encodeURIComponent, String, Number, Array, Object, JSON, Math, Promise});
  vm.runInContext(bundle + '\nthis.api={iwRowHtml,iwRowsHtml,iwCoverageHtml,iwVerdict,iwEmptyText,iwErrorText,iwEscape,loadIdentityWork,identityWorkParams};', context);
  return context.api;
}
const api = loadView();
const SHA = 'a'.repeat(64);
const row = extra => ({key: 'lbc:' + SHA + ':Aa1', type: 'letterboxd_rated_candidate', status: 'pending', reason: null, disposition: 'waiting', title: 'The Matrix', year: 1999, shortCode: 'Aa1', archiveSha256: SHA, provenance: [{source: 'letterboxd_archive', ref: SHA}, {source: 'archive_chunk', ref: '0'}], lastProgressAt: '2026-11-10T10:00:00.000Z', ageMs: 9 * 86400000, film: null, observedHints: [], ...extra});

// escaping and the Film rule
{
  const evil = api.iwRowHtml(row({title: '<img src=x onerror=alert(1)>', reason: '"><b>x</b>', key: 'k"><x'}));
  assert.doesNotMatch(evil, /<img|<b>x|"><x/, 'every answer value is escaped');
  assert.doesNotMatch(api.iwRowHtml(row()), /href="\/admin\?kind=film/, 'no Film link without proof');
  assert.match(api.iwRowHtml(row()), /Фильм не подтверждён/);
  const proven = api.iwRowHtml(row({status: 'verified', disposition: 'resolved', film: {filmId: 'film:Ab1x', tmdbId: '603', proof: 'film_rated_admission'}}));
  assert.match(proven, /href="\/admin\?kind=film&amp;id=film%3AAb1x"/); assert.match(proven, /href="\/admin\/identity\/group\?tmdbId=603"/); assert.match(proven, /подтверждено admission в D1 по архиву и коду/);
  assert.match(api.iwRowHtml(row({status: 'verified', reason: 'admission_unconfirmed', disposition: 'needs_owner_review'})), /в D1 нет admission, совпадающего и по архиву, и по короткому коду/);
  const hinted = api.iwRowHtml(row({observedHints: [{kind: 'title_year_match', trusted: false, ref: 'epg:x'}]}));
  assert.match(hinted, /Не доказано, фильм не назначен/); assert.match(hinted, /epg:x/);
  assert.match(api.iwRowHtml(row({title: null, year: null})), /<h4 class="iw-title">Aa1/, 'a row without a title is headed by its short code');
  const lanes = api.iwRowsHtml([row({type: 'film', key: 'film:1'}), row({type: 'film', key: 'film:2'}), row()]);
  assert.equal((lanes.match(/class="iw-lane"/g) || []).length, 3 - 1, 'consecutive rows of one lane share one heading');
}
// coverage and verdict wording
{
  const coverage = {film: {state: 'partial', observed: 2}, epg_observation: {state: 'unavailable', reason: 'index_unavailable'}, letterboxd_rated_candidate: {enumeration: {state: 'partial', reason: 'unindexed_archives', registered: 1, listed: 2, unindexed: 1}, counts: {basis: 'registry_estimate', summarizedAt: '2026-11-18T10:00:00.000Z', state: 'estimate', byStatus: {pending: 3, admitting: 0, needs_review: 1, verified: 0, removed: 0}}, page: {archiveSha256: SHA, state: 'registry_stale', indexed: true}, selected: null}};
  const out = api.iwCoverageHtml(coverage);
  assert.match(out, /оценка по реестру/); assert.match(out, /не проверены/); assert.match(out, /ожидают 3/);
  assert.match(out, /частичное: есть архивы, которых нет в реестре/); assert.match(out, /не в реестре 1/);
  assert.match(out, /документ изменился после записи реестра/); assert.match(out, /по каждому архиву отдельно/);
  assert.match(out, /не прочитаны \(index_unavailable\)\. Это не значит, что их нет/);
  assert.doesNotMatch(out, /полное покрытие|нет работы|всё в порядке/i);
  const complete = api.iwCoverageHtml({letterboxd_rated_candidate: {enumeration: {state: 'complete', registered: 2, listed: 2, unindexed: 0}, counts: {state: 'estimate', summarizedAt: null, byStatus: {pending: 0, admitting: 0, needs_review: 0, verified: 0, removed: 0}}, page: {state: 'read_whole'}}});
  assert.match(complete, /полное \(проверено только наличие префиксов\)/); assert.doesNotMatch(complete, /нет работы|полное покрытие/);
  assert.match(api.iwCoverageHtml({letterboxd_rated_candidate: {enumeration: {state: 'partial', reason: 'registry_invalid'}, counts: {state: 'invalid', byStatus: null}, page: {state: 'not_read'}}}), /реестр недоступен \(invalid\), оценки нет/);
  // an absent registry is no estimate: no zeros, whatever the listing holds
  const absent = api.iwCoverageHtml({letterboxd_rated_candidate: {enumeration: {state: 'partial', reason: 'unindexed_archives', registered: 0, listed: 3, unindexed: 3}, counts: {basis: 'registry_estimate', summarizedAt: null, state: 'absent', byStatus: {pending: 0, admitting: 0, needs_review: 0, verified: 0, removed: 0}}, page: {archiveSha256: SHA, state: 'read_whole', indexed: false}}});
  assert.match(absent, /реестр архивов ещё не создан, оценки нет/); assert.match(absent, /не вошедших в реестр: 3/);
  assert.doesNotMatch(absent, /ожидают 0|оценка по реестру/, 'zero counts of an absent registry are never shown as an estimate');
  // a partially indexed registry: the estimate is scoped to the registered archives and says the others are unknown
  const partial = api.iwCoverageHtml({letterboxd_rated_candidate: {enumeration: {state: 'partial', reason: 'unindexed_archives', registered: 1, listed: 3, unindexed: 2}, counts: {basis: 'registry_estimate', summarizedAt: '2026-11-18T10:00:00.000Z', state: 'estimate', byStatus: {pending: 0, admitting: 0, needs_review: 0, verified: 0, removed: 0}}, page: {state: 'read_whole'}}});
  assert.match(partial, /только по архивам, которые есть в реестре \(1\)/); assert.match(partial, /Архивы вне реестра \(2\) в эти счётчики не входят, их содержимое неизвестно/);
  assert.match(api.iwCoverageHtml({letterboxd_rated_candidate: {enumeration: {state: 'partial', reason: 'listing_truncated', registered: 1, listed: 1000}, counts: {state: 'estimate', byStatus: {pending: 1, admitting: 0, needs_review: 0, verified: 0, removed: 0}}, page: {state: 'not_read'}}}), /могут быть архивы, о которых счётчики ничего не говорят/);
  assert.doesNotMatch(complete, /вне реестра|могут быть архивы/, 'a complete enumeration adds no scope warning');
  assert.match(complete, /только по архивам, которые есть в реестре/, 'the estimate is always scoped to the registered archives');
  assert.match(api.iwCoverageHtml({}), /Покрытие не прочитано/);
  assert.match(api.iwCoverageHtml({letterboxd_rated_candidate: {enumeration: {state: 'complete'}, counts: {state: 'absent', byStatus: {pending: 0, admitting: 0, needs_review: 0, verified: 0, removed: 0}}, page: {state: 'read_whole'}, selected: SHA}}), /Это не покрытие всех архивов/);
  assert.match(api.iwVerdict({mode: 'ready', rows: [1, 2], nextCursor: 'c', coverage}), /Показано записей: 2\. Есть следующая страница\. Покрытие частичное/);
  assert.doesNotMatch(api.iwVerdict({mode: 'ready', rows: [], nextCursor: null, coverage: {letterboxd_rated_candidate: {enumeration: {state: 'complete'}, page: {state: 'read_whole'}}}}), /нет работы/);
  assert.match(api.iwEmptyText({rows: [], nextCursor: 'c', coverage}), /нажмите «Показать ещё»/);
  assert.match(api.iwEmptyText({rows: [], nextCursor: null, coverage}), /Перечисление архивов частичное, поэтому это не означает, что работы нет/);
  assert.match(api.iwEmptyText({rows: [], nextCursor: null, coverage}), /пустота не доказана/);
  // The archive evidence page coverage (ADR 0234). The route does not send it yet; when it does, an incomplete or degraded page never reads as an exhausted scan or an empty queue.
  const evidenceLane = evidence => ({letterboxd_rated_candidate: {enumeration: {state: 'complete'}, counts: {state: 'absent', byStatus: {pending: 0, admitting: 0, needs_review: 0, verified: 0, removed: 0}}, page: {state: 'read_whole', archiveSha256: SHA, evidence}}});
  const retry = api.iwCoverageHtml(evidenceLane({status: 'incomplete', reason: 'retry_alone', blocked: 'Aa1<', verified: 0, unreadable: 0, byReason: {}, complete: false}));
  assert.match(retry, /Проверка evidence не завершена/); assert.match(retry, /Код Aa1&lt; не удалось проверить/); assert.match(retry, /проверить отдельно/); assert.match(retry, /нажмите «Показать ещё»/);
  assert.match(retry, /не завершённый обход и не пустая очередь/);
  const final = api.iwCoverageHtml(evidenceLane({status: 'incomplete', reason: 'code_over_budget', blocked: 'Aa1', verified: 0, unreadable: 0, byReason: {}, complete: false}));
  assert.match(final, /один код не помещается в бюджет запросов/); assert.doesNotMatch(final, /нажмите «Показать ещё»/);
  const degraded = api.iwCoverageHtml(evidenceLane({status: 'ok', verified: 50, unreadable: 3, byReason: {evidence_read: 3}, complete: false}));
  assert.match(degraded, /Evidence прочитан не полностью/); assert.match(degraded, /У 3 из 50 проверенных кандидатов показан вердикт только по admission/); assert.match(degraded, /ошибка чтения хранилища: 3/);
  const stopped = api.iwCoverageHtml(evidenceLane({status: 'ok', verified: 50, unreadable: 0, byReason: {}, stoppedBy: 'budget', complete: true}));
  assert.match(stopped, /остановлена по бюджету запросов/); assert.doesNotMatch(stopped, /не завершена|не полностью/);
  const clean = api.iwCoverageHtml(evidenceLane({status: 'ok', verified: 50, unreadable: 0, byReason: {}, stoppedBy: null, complete: true}));
  assert.doesNotMatch(clean, /Проверка evidence|Evidence прочитан|остановлена/);
  assert.doesNotMatch(api.iwCoverageHtml(evidenceLane(undefined)), /Проверка evidence|Evidence прочитан/);
  assert.match(api.iwVerdict({mode: 'ready', rows: [], nextCursor: null, coverage: evidenceLane({status: 'incomplete', reason: 'code_over_budget', blocked: 'Aa1'})}), /Покрытие частичное/);
  assert.match(api.iwVerdict({mode: 'ready', rows: [1], nextCursor: null, coverage: evidenceLane({status: 'ok', verified: 5, unreadable: 1, byReason: {evidence_read: 1}})}), /Покрытие частичное/);
  assert.doesNotMatch(api.iwVerdict({mode: 'ready', rows: [1], nextCursor: null, coverage: evidenceLane({status: 'ok', verified: 5, unreadable: 0, byReason: {}})}), /Покрытие частичное/);
  assert.match(api.iwEmptyText({rows: [], nextCursor: null, coverage: evidenceLane({status: 'incomplete', reason: 'code_over_budget', blocked: 'Aa1'})}), /Проверка evidence не завершена или прочитана не полностью, пустота не доказана/);
  assert.doesNotMatch(api.iwEmptyText({rows: [], nextCursor: null, coverage: evidenceLane({status: 'ok', verified: 5, unreadable: 0, byReason: {}})}), /Проверка evidence/);
  assert.match(api.iwErrorText('storage_unavailable'), /Хранилище сейчас недоступно/); assert.match(api.iwErrorText('weird<'), /weird&lt;/);
  // AIR-1053: every 503 a later page can answer (identity-work route) has its own Russian text.
  for (const code of ['observation_index_unavailable', 'localization_unavailable', 'metadata_unavailable', 'diary_unavailable', 'admission_unavailable', 'archive_list_unavailable', 'archive_unavailable']) assert.match(api.iwErrorText(code), /[А-Я].*Это не конец списка/, code);
}
// client: params, pin only with a cursor, stale and error mapping, no write
{
  assert.deepEqual({...api.identityWorkParams({type: 'film', disposition: '', include: true, q: ' '.trim()}, null)}, {type: 'film', disposition: null, include: 'resolved', q: null, limit: 25, cursor: null});
  assert.equal(api.identityWorkParams({type: '', disposition: 'blocked', include: true, q: ''}, 'c').include, null, 'a disposition filter already decides about resolved rows');
  const seen = [];
  const reply = (status, body) => async url => {seen.push(String(url)); return {ok: status < 400, status, json: async () => body};};
  const body = {pin: 'P1', snapshot: {}, rows: [{key: 'a'}], nextCursor: 'n1', coverage: {film: {state: 'partial'}}};
  const first = await api.loadIdentityWork({type: '', disposition: '', include: false, q: ''}, null, {fetch: reply(200, body), pin: 'ignored'});
  assert.deepEqual([first.mode, first.pin, first.rows.length, first.nextCursor], ['ready', undefined, 1, 'n1']);
  assert.doesNotMatch(seen[0], /pin=/, 'the first page carries no pin');
  const more = await api.loadIdentityWork({type: '', disposition: '', include: false, q: ''}, 'n1', {fetch: reply(200, body), pin: 'P1'});
  assert.match(seen[1], /cursor=n1/); assert.doesNotMatch(seen[1], /pin=/, 'no list pin (ADR 0273 S7)'); assert.equal(more.mode, 'ready');
  assert.equal((await api.loadIdentityWork({}, 'n1', {fetch: reply(400, {error: 'stale_cursor'}), pin: 'P1'})).error, 'stale_cursor');
  assert.deepEqual({...(await api.loadIdentityWork({}, null, {fetch: reply(503, {error: 'storage_unavailable'})}))}, {mode: 'error', error: 'storage_unavailable'});
  assert.equal((await api.loadIdentityWork({}, null, {fetch: async () => {throw new TypeError('x');}})).error, 'network');
}

// ---- controller over a DOM stand-in ----
function node(id) {
  const listeners = {};
  return {id, value: '', checked: false, hidden: false, disabled: false, textContent: '', innerHTML: '', dataset: {}, attrs: {}, listeners,
    addEventListener(type, fn) {listeners[type] = fn;}, setAttribute(name, value) {this.attrs[name] = value;}};
}
async function runController(responses, extra = {}, source = '') {
  const ids = ['iw-section', 'iw-form', 'iw-type', 'iw-disposition', 'iw-q', 'iw-include', 'iw-reset', 'iw-refresh', 'iw-reload', 'iw-retry', 'iw-more', 'iw-loading', 'iw-error', 'iw-error-text', 'iw-stale', 'iw-verdict', 'iw-results', 'iw-empty', 'iw-empty-text', 'iw-coverage-body'];
  const nodes = Object.fromEntries(ids.map(id => [id, node(id)]));
  const calls = [];
  const context = vm.createContext({URLSearchParams, Intl, Date, encodeURIComponent, String, Number, Array, Object, JSON, Math, Promise, AbortController, setTimeout,
    document: {querySelector: selector => (extra.__query && extra.__query(selector)) || nodes[selector.slice(1)] || null},
    ...extra,
    fetch: async url => {calls.push(String(url)); const next = responses.shift(); if (next.gate) await next.gate; return {ok: next.status < 400, status: next.status, json: async () => next.body};}});
  vm.runInContext(bundleAdmin([text.client, text.iwClient, text.view, source, text.controller]) + '\nthis.iwLive=iwLive;', context);
  const settle = () => new Promise(resolve => setTimeout(resolve, 5));
  await settle();
  return {nodes, calls, live: context.iwLive, settle, idle: () => vm.runInContext('iwIdle()', context), more: () => vm.runInContext('onLimboMore()', context), context};
}
const ok = (rows, next, pin = 'P1') => ({status: 200, body: {pin, snapshot: {}, rows, nextCursor: next, coverage: {film: {state: 'partial'}, letterboxd_rated_candidate: {enumeration: {state: 'complete'}, counts: {state: 'estimate', summarizedAt: null, byStatus: {pending: 0, admitting: 0, needs_review: 0, verified: 0, removed: 0}}, page: {state: 'read_whole'}}}}});
{
  const view = await runController([ok([row()], 'n1'), ok([row({key: 'lbc:' + SHA + ':Bb2', shortCode: 'Bb2'})], null)]);
  assert.equal(view.calls.length, 1); assert.match(view.calls[0], /^\/api\/admin\/identity-work\?limit=25$/);
  assert.equal(view.nodes['iw-more'].hidden, false); assert.match(view.nodes['iw-results'].innerHTML, /data-iw-key="lbc:/);
  assert.match(view.nodes['iw-verdict'].textContent, /Показано записей: 1\. Есть следующая страница/);
  view.nodes['iw-more'].listeners.click(); await view.settle();
  assert.match(view.calls[1], /cursor=n1/); assert.doesNotMatch(view.calls[1], /pin=/);
  assert.equal((view.nodes['iw-results'].innerHTML.match(/data-iw-key=/g) || []).length, 2); assert.equal(view.nodes['iw-more'].hidden, true);
}
// The archive evidence coverage across appended pages of one query (ADR 0234). Rows are appended, coverage is the page just loaded, so what an earlier page
// of the same query left undecided must stay flagged, a retry_alone page must not leave a stale warning, and a new query starts clean.
{
  const counts = {pending: 0, admitting: 0, needs_review: 0, verified: 5, removed: 0};
  const evPage = (rows, next, evidence, archive = SHA) => ({status: 200, body: {pin: 'P1', snapshot: {}, rows, nextCursor: next, coverage: {film: {state: 'partial'}, letterboxd_rated_candidate: {enumeration: {state: 'complete'}, counts: {state: 'absent', byStatus: counts}, page: {state: 'read_whole', archiveSha256: archive, evidence}}}}});
  const degradedEv = (unreadable, reason = 'evidence_read') => ({status: 'ok', verified: 50, unreadable, byReason: {[reason]: unreadable}, stoppedBy: null, complete: false});
  const cleanEv = {status: 'ok', verified: 10, unreadable: 0, byReason: {}, stoppedBy: null, complete: true};
  const coverageOf = view => view.nodes['iw-coverage-body'].innerHTML;
  const more = async view => {view.nodes['iw-more'].listeners.click(); await view.settle();};
  // a degraded EMPTY page, then a clean terminal page: the warning and the non-proof stay
  {
    const view = await runController([evPage([], 'n1', degradedEv(3)), evPage([], null, cleanEv, 'b'.repeat(64))]);
    assert.match(coverageOf(view), /Evidence прочитан не полностью/);
    await more(view);
    assert.match(coverageOf(view), /Раньше в этом списке/); assert.match(coverageOf(view), /у 3 проверенных кандидатов показан вердикт только по admission/); assert.match(coverageOf(view), /ошибка чтения хранилища: 3/);
    assert.doesNotMatch(coverageOf(view), /Evidence прочитан не полностью/, 'the clean current page is not described as degraded');
    assert.equal(view.nodes['iw-empty'].hidden, false); assert.match(view.nodes['iw-empty-text'].textContent, /пустота не доказана/);
    assert.match(view.nodes['iw-verdict'].textContent, /Покрытие частичное/);
  }
  // a degraded page WITH rows, then a clean page with rows: the accumulated list stays flagged
  {
    const view = await runController([evPage([row()], 'n1', degradedEv(2)), evPage([row({key: 'lbc:' + SHA + ':Bb2', shortCode: 'Bb2'})], null, cleanEv)]);
    await more(view);
    assert.equal((view.nodes['iw-results'].innerHTML.match(/data-iw-key=/g) || []).length, 2);
    assert.match(coverageOf(view), /Раньше в этом списке/); assert.match(view.nodes['iw-verdict'].textContent, /Покрытие частичное/);
  }
  // retry_alone, then success: no stale incomplete warning and no flag
  {
    const view = await runController([evPage([], 'n1', {status: 'incomplete', reason: 'retry_alone', blocked: 'Aa1', verified: 0, unreadable: 0, byReason: {}, complete: false}), evPage([row()], null, cleanEv)]);
    assert.match(coverageOf(view), /Проверка evidence не завершена/); assert.match(coverageOf(view), /нажмите «Показать ещё»/);
    assert.equal(view.nodes['iw-more'].hidden, false);
    await more(view);
    assert.doesNotMatch(coverageOf(view), /Проверка evidence не завершена|Раньше в этом списке|Evidence прочитан/);
    assert.doesNotMatch(view.nodes['iw-verdict'].textContent, /Покрытие частичное/); assert.equal(view.nodes['iw-empty'].hidden, true);
  }
  // degraded, then a FINAL incomplete: both are on screen, the current one and the earlier one
  {
    const view = await runController([evPage([row()], 'n1', degradedEv(4)), evPage([], null, {status: 'incomplete', reason: 'code_over_budget', blocked: 'Zz9', verified: 0, unreadable: 0, byReason: {}, complete: false})]);
    await more(view);
    assert.match(coverageOf(view), /Проверка evidence не завершена/); assert.match(coverageOf(view), /Код Zz9/); assert.match(coverageOf(view), /Раньше в этом списке/);
  }
  // across archives: unreadable counts of different archives add up, and an earlier final incomplete code is named
  {
    const view = await runController([evPage([row()], 'n1', degradedEv(3)), evPage([], 'n2', degradedEv(2, 'invalid_value'), 'b'.repeat(64)), evPage([], null, cleanEv, 'c'.repeat(64))]);
    await more(view); await more(view);
    assert.match(coverageOf(view), /у 5 проверенных кандидатов/); assert.match(coverageOf(view), /ошибка чтения хранилища: 3/); assert.match(coverageOf(view), /значение вне схемы: 2/);
  }
  // a later page response WITHOUT the candidate lane keeps the earlier-pages warning
  {
    const noLane = {status: 200, body: {pin: 'P1', snapshot: {}, rows: [row({key: 'lbc:' + SHA + ':Bb2', shortCode: 'Bb2'})], nextCursor: null, coverage: {film: {state: 'partial'}}}};
    const view = await runController([evPage([row()], 'n1', degradedEv(3)), noLane]);
    await more(view);
    assert.match(coverageOf(view), /Раньше в этом списке/); assert.match(coverageOf(view), /у 3 проверенных кандидатов/);
    assert.match(view.nodes['iw-verdict'].textContent, /Покрытие частичное/);
  }
  // a new query (first page) starts clean; so does a reload after a stale read
  {
    const view = await runController([evPage([row()], 'n1', degradedEv(3)), evPage([row()], null, cleanEv)]);
    view.nodes['iw-form'].listeners.submit({preventDefault() {}}); await view.settle();
    assert.doesNotMatch(coverageOf(view), /Раньше в этом списке|Evidence прочитан/);
  }
  {
    const view = await runController([evPage([row()], 'n1', degradedEv(3)), {status: 400, body: {error: 'stale_cursor'}}, evPage([row()], null, cleanEv)]);
    await more(view);
    assert.equal(view.live.mode, 'stale');
    view.nodes['iw-reload'].listeners.click(); await view.settle();
    assert.doesNotMatch(coverageOf(view), /Раньше в этом списке|Evidence прочитан/);
  }
}
{
  const view = await runController([ok([row()], 'n1'), {status: 400, body: {error: 'stale_cursor'}}, ok([row()], null, 'P2')]);
  view.nodes['iw-more'].listeners.click(); await view.settle();
  assert.equal(view.live.mode, 'stale'); assert.equal(view.nodes['iw-stale'].hidden, false);
  assert.match(view.nodes['iw-results'].innerHTML, /data-iw-key=/, 'rows stay, flagged by the banner');
  view.nodes['iw-reload'].listeners.click(); await view.settle();
  assert.equal(view.live.mode, 'ready'); assert.equal(view.nodes['iw-stale'].hidden, true); assert.doesNotMatch(view.calls[2], /cursor=/, 'reload starts from the first page'); assert.doesNotMatch(view.calls[2], /pin=/);
}
{
  // a failed first page of a NEW query shows nothing of the previous query and pages with no old cursor
  const view = await runController([ok([row()], 'n1'), {status: 503, body: {error: 'storage_unavailable'}}, ok([], null, 'P2')]);
  assert.match(view.nodes['iw-results'].innerHTML, /data-iw-key=/); assert.equal(view.nodes['iw-more'].hidden, false);
  view.nodes['iw-type'].value = 'film'; view.nodes['iw-q'].value = 'other';
  view.nodes['iw-form'].listeners.submit({preventDefault() {}}); await view.settle();
  assert.equal(view.live.mode, 'error'); assert.equal(view.nodes['iw-error'].hidden, false);
  assert.doesNotMatch(view.nodes['iw-results'].innerHTML, /data-iw-key=/, 'no row of the previous query stays as current');
  assert.match(view.nodes['iw-coverage-body'].innerHTML, /Покрытие не прочитано/, 'nor its coverage');
  assert.equal(view.nodes['iw-more'].hidden, true, 'no paging after a failed first page');
  assert.equal(view.nodes['iw-empty'].hidden, true, 'a failed read is not an empty list');
  assert.match(view.nodes['iw-verdict'].textContent, /Очередь не прочитана/);
  assert.equal(view.live.next, null);
  view.nodes['iw-retry'].listeners.click(); await view.settle();
  assert.doesNotMatch(view.calls[2], /cursor=|pin=/, 'the retry starts from the first page');
  assert.match(view.calls[2], /type=film/); assert.equal(view.live.mode, 'ready');
}
{
  // a failed "show more" keeps paging, a stale one hides it
  const view = await runController([ok([row()], 'n1'), {status: 503, body: {error: 'network'}}]);
  view.nodes['iw-more'].listeners.click(); await view.settle();
  assert.equal(view.live.mode, 'error'); assert.equal(view.nodes['iw-more'].hidden, false);
  // AIR-1030: the refusal of an unread source keeps the rows and the cursor, says why, and either button repeats the same page.
  for (const button of ['iw-more', 'iw-retry']) {
    const walk = await runController([ok([row()], 'n1'), {status: 503, body: {error: 'diary_unavailable'}}, ok([row({key: 'lbc:second'})], null)]);
    walk.nodes['iw-more'].listeners.click(); await walk.settle();
    assert.equal(walk.live.rows.length, 1); assert.equal(walk.live.next, 'n1');
    assert.match(walk.nodes['iw-error-text'].textContent, /Diary.*не конец списка/);
    assert.match(walk.nodes['iw-verdict'].textContent, /Следующая страница не прочитана/);
    walk.nodes[button].listeners.click(); await walk.settle();
    assert.match(walk.calls[2], /cursor=n1/, button);
    assert.equal(walk.live.rows.length, 2);
  }
  const stale = await runController([ok([row()], 'n1'), {status: 400, body: {error: 'stale_cursor'}}]);
  stale.nodes['iw-more'].listeners.click(); await stale.settle();
  assert.equal(stale.live.mode, 'stale'); assert.equal(stale.nodes['iw-more'].hidden, true);
}
{
  const view = await runController([{status: 503, body: {error: 'storage_unavailable'}}, ok([], null)]);
  assert.equal(view.nodes['iw-error'].hidden, false); assert.match(view.nodes['iw-error-text'].textContent, /Хранилище сейчас недоступно/);
  view.nodes['iw-retry'].listeners.click(); await view.settle();
  assert.equal(view.nodes['iw-error'].hidden, true); assert.equal(view.nodes['iw-empty'].hidden, false); assert.doesNotMatch(view.nodes['iw-empty-text'].textContent, /нет работы/);
}
{
  const view = await runController([ok([row()], null), ok([], null)]);
  view.nodes['iw-type'].value = 'film'; view.nodes['iw-q'].value = '  matrix '; view.nodes['iw-disposition'].value = 'blocked';
  view.nodes['iw-form'].listeners.submit({preventDefault() {}}); await view.settle();
  assert.match(view.calls[1], /type=film/); assert.match(view.calls[1], /disposition=blocked/); assert.match(view.calls[1], /q=matrix/); assert.doesNotMatch(view.calls[1], /include=/);
  view.nodes['iw-reset'].listeners.click(); await view.settle();
  assert.equal(view.nodes['iw-type'].value, ''); assert.equal(view.nodes['iw-q'].value, '');
  assert.ok(view.calls.every(call => call.startsWith('/api/admin/identity-work')), 'no other request');
}
console.log('admin-identity-work-page: ok');
