// «Не тот фильм» in the browser, on the scripts the Worker serves: the film page button, then the Limb with the two steps, the replacement and its
// result, «Отвязать», «Убрать из каталога», «Только отвязать», «Не фильм» and the programme hold. Offline.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {workerBundle} from './worker-bundle.mjs';

const built = fs.readFileSync(workerBundle().index, 'utf8');
const ASSETS = JSON.parse(built.slice('const ASSETS='.length, built.indexOf(';\nconst FILM_TITLE_DICTIONARY')));
const script = ASSETS['/admin-limb.js'].body;
assert.match(ASSETS['/admin/limb'].body, /id="garden"/);

// The button: only for records the read names; a title match has none.
{
  const app = ASSETS['/app.js'].body;
  const source = app.slice(app.indexOf('function filmWrongMatch('), app.indexOf('function filmAvailability('));
  const button = vm.runInNewContext(source + 'filmWrongMatch', {URLSearchParams, location: {pathname: '/film/tmdb_1'}, escapeHTML: value => String(value).replaceAll('&', '&amp;')});
  assert.equal(button({id: 'x', read: {availability: {records: []}}}), '');
  assert.equal(button({id: 'x'}), '');
  const html = button({id: 'tmdb_1', filmId: 'film:tmdb:1', read: {availability: {records: ['дом|']}}});
  assert.match(html, /href="\/admin\/limb\?film=film%3Atmdb%3A1&amp;from=%2Ffilm%2Ftmdb_1&amp;record=.+">Не тот фильм</);
}

const film = (tmdbId, title, year, extra = {}) => ({tmdbId, title, original: title, year, runtime: 101, countries: [], directors: [], cast: [], overview: null, poster: null, refusal: null, ...extra});
const card = (extra = {}) => ({programme: {title: 'Белый шум', year: null, minutes: [105], description: 'x', categories: []}, decisionHash: 'hash-1', searchFailed: false, hold: null,
  current: film('1', 'Белый шум', 2005), candidates: [film('2', 'Белый шум', 2022)], ...extra});

async function boot({records = ['белый шум|'], read = card(), lost = false, hold = null} = {}) {
  const sent = [], listeners = {};
  const garden = {innerHTML: '', addEventListener: (type, fn) => { listeners[type] = fn; }, querySelector: () => ({scrollIntoView() {}})};
  const reply = (body, status = 200) => ({ok: status < 400, status, json: async () => body});
  const fetch = async (input, init = {}) => {
    const url = new URL(input, 'https://admin.test');
    const call = {path: url.pathname.replace('/api/admin', ''), method: init.method || 'GET', body: init.body && JSON.parse(init.body)};
    sent.push(call);
    if (call.path === '/limb/candidates') return reply({...read, hold});
    if (call.path === '/discovery-recovery') return reply({pin: 'pin-1'});
    if (call.path === '/discovery-recovery/identity-confirm') return reply({confirmation: {idempotencyKey: 'r1'}, scope: {decisionHash: 'hash-1'}});
    if (call.path === '/discovery-recovery/identity-correct') { if (lost) throw new Error('lost'); return reply({state: 'applied', receipt: {decisionHash: 'hash-2'}}); }
    if (call.path === '/discovery-recovery/not-film') return reply({decisionHash: 'hash-3'});
    if (call.path === '/discovery-recovery/revoke-preview') return reply({pin: 'pin-2'});
    if (call.path === '/discovery-recovery/revoke-confirm') return reply({confirmation: {}});
    if (call.path === '/discovery-recovery/revoke-execute') return reply({state: 'applied'});
    if (call.path.startsWith('/api/catalog/film-id/')) return reply({sections: {availability: {state: 'present', shows: []}}});
    if (call.path.startsWith('/films/')) return reply({result: call.body.action === 'remove' ? 'removed' : 'restored'});
    throw new Error('unexpected ' + call.path);
  };
  const search = '?' + new URLSearchParams([['film', 'film:tmdb:1'], ['from', '/film/tmdb_1'], ...records.map(key => ['record', key])]);
  const context = vm.createContext({setTimeout: () => 0, clearTimeout() {}, URL, URLSearchParams, fetch, Intl, console, crypto: globalThis.crypto, document: {querySelector: () => garden},
    location: {search}, localStorage: {getItem: () => null, setItem() {}}});
  vm.runInContext(script, context);
  const settle = async () => { for (let i = 0; i < 30; i++) await new Promise(resolve => setImmediate(resolve)); };
  const click = async (name, value) => {
    assert.ok(garden.innerHTML.includes(`${name}="${value}"`), `no ${name}=${value} on screen`);
    listeners.click({target: {closest: selector => selector === `[${name}]` ? {getAttribute: () => value} : null}});
    await settle();
  };
  await settle();
  const writes = () => sent.filter(call => call.method === 'POST').map(call => call.path.replace('/discovery-recovery/', ''));
  return {sent, click, writes, html: () => garden.innerHTML};
}

// Replace: the two steps next to what is attached now, then one line per change, «Отвязать» and «Убрать из каталога».
{
  const page = await boot();
  assert.match(page.html(), /Сейчас привязан/);
  assert.match(page.html(), /К фильму/);
  assert.doesNotMatch(page.html(), /Позже|из 10|Мои ответы/);
  await page.click('data-choose', '2');
  assert.match(page.html(), /Заменить для всех показов/);
  assert.deepEqual(page.writes(), []);
  await page.click('data-pick', '2');
  assert.deepEqual(page.writes(), ['identity-confirm', 'identity-correct']);
  assert.equal(page.sent.find(call => call.path.endsWith('identity-confirm')).body.effect, 'assign');
  assert.match(page.html(), /Заменил.*<b>Белый шум<\/b> <span><span aria-hidden="true">→<\/span>&nbsp;Белый шум · 2022<\/span>/);
  assert.match(page.html(), />Отвязать<.*остался в каталоге, показов нет.*Убрать из каталога/);
  assert.doesNotMatch(page.html(), />Отменить</);
  await page.click('data-act', 'result-unlink');
  assert.match(page.html(), /✓ Отвязано/);
  await page.click('data-act', 'shelve');
  assert.match(page.html(), /убран из каталога.*Вернуть/);
  assert.equal(page.sent.find(call => call.path.startsWith('/films/')).path, '/films/film%3Atmdb%3A1/removal');
}
// «Только отвязать» is one rejection; «Не фильм» is that and then the mark over the new decision.
for (const [action, writes, head] of [['unlink', ['identity-confirm', 'identity-correct'], 'Отвязал'], ['notfilm', ['identity-confirm', 'identity-correct', 'not-film'], 'Не фильм']]) {
  const page = await boot();
  await page.click('data-act', action);
  assert.deepEqual(page.writes(), writes);
  assert.equal(page.sent.find(call => call.path.endsWith('identity-confirm')).body.effect, 'reject');
  if (action === 'notfilm') assert.equal(page.sent.find(call => call.path.endsWith('not-film')).body.expectedDecisionHash, 'hash-2');
  assert.match(page.html(), new RegExp(`<h2>${head}</h2>`));
}
// An unknown outcome is said and nothing is offered again.
{
  const page = await boot({lost: true});
  await page.click('data-act', 'unlink');
  assert.match(page.html(), /Неизвестно, сохранилось ли/);
  assert.doesNotMatch(page.html(), /data-pick|data-act="unlink"/);
}
// While the programme is published the writing buttons are off.
{
  const page = await boot({hold: {kind: 'epg'}});
  assert.match(page.html(), /data-act="unlink" disabled/);
  assert.match(page.html(), /data-act="notfilm" disabled/);
}
// Two titles behind one film: the owner says which.
{
  const page = await boot({records: ['белый шум|', 'white noise|2005']});
  assert.match(page.html(), /Под каким названием\?.*White noise, 2005/);
  assert.equal(page.sent.length, 0);
  await page.click('data-record', '0');
  assert.match(page.html(), /Сейчас привязан/);
}
console.log('limb wrong match ui ok');
