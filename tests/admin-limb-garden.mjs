// The Limb page as weeding (ADR 0306), on the script the Worker actually serves: one card, one read per card, the existing confirm, execute
// and revoke for «Это он» and «Отменить», the «Не фильм» write and its reversal (ADR 0312), «Позже» in the browser only, the bed of ten, and no button that cannot work. Offline.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {workerBundle} from './worker-bundle.mjs';

const built = fs.readFileSync(workerBundle().index, 'utf8');
const ASSETS = JSON.parse(built.slice('const ASSETS='.length, built.indexOf(';\nconst FILM_TITLE_DICTIONARY')));
const script = ASSETS['/admin-limb.js'].body;
assert.match(ASSETS['/admin/limb'].body, /id="garden"/);

const film = (tmdbId, title, year, runtime, refusal = null) => ({tmdbId, title, original: title, year, runtime, countries: [], directors: [], cast: [], overview: null, poster: null, refusal});
const row = (key, title, year, group = 'year') => ({key, title, year, minutes: [89], group});
const answer = (title, year, candidates, extra = {}) => ({programme: {title, year, minutes: [89], description: '<b>x</b>', categories: []}, query: title, candidates, decisionHash: 'hash-1', searchFailed: false, ...extra});

async function boot({answers, rows, cards, next = null, later, execute = {state: 'applied'}, stuck, hash = 'hash-1', marked, similar, confirm, remove} = {}) {
  const sent = [], listeners = {};
  const scrolled = [];
  const garden = {innerHTML: '', addEventListener: (type, fn) => { listeners[type] = fn; }, querySelector: selector => ({scrollIntoView: options => scrolled.push(`${selector} ${options.block}`)})};
  const store = new Map(later ? [['limb-later', JSON.stringify(later)]] : []);
  const reply = (body, status = 200) => ({ok: status < 400, status, json: async () => body});
  const fetch = async (input, init = {}) => {
    const url = new URL(input, 'https://admin.test');
    const call = {path: url.pathname.replace('/api/admin', ''), method: init.method || 'GET', params: url.searchParams, body: init.body && JSON.parse(init.body)};
    sent.push(call);
    if (call.path === '/limb/stuck') return stuck ? stuck(call) : reply({rows, next});
    if (call.path === '/limb/answers') return answers ? reply(structuredClone(answers)) : reply({error: 'storage_unavailable'}, 503);
    if (call.path === '/limb/candidates') return cards[call.params.get('key')] ? reply(cards[call.params.get('key')]) : reply({error: 'storage_unavailable'}, 503);
    if (call.path === '/discovery-recovery/not-film') { if (execute === 'lost') throw new Error('lost'); return reply({key: call.body.key, notFilm: call.body.notFilm, changed: true, decisionHash: 'hash-marked'}); }
    if (call.path === '/limb/not-film') return reply(marked || {rows: [{key: 'd|', title: 'Шоу', year: null, decisionHash: 'hash-d'}], next: null});
    if (call.path === '/discovery-recovery/group-preview') return similar === 'hang' ? new Promise(() => {}) : similar ? reply({rows: similar}) : reply({error: 'storage_unavailable'}, 503);
    if (call.path === '/discovery-recovery') return reply({pin: 'pin-1'});
    if (call.path === '/discovery-recovery/identity-confirm' && confirm) return reply(confirm, 409);
    if (call.path === '/discovery-recovery/added-film-remove') { if (remove === 'lost') throw new Error('lost'); return reply(remove || {result: 'removed'}); }
    if (call.path.startsWith('/films/')) return reply({result: 'restored'});
    if (call.path === '/discovery-recovery/identity-confirm') return reply({confirmation: {idempotencyKey: call.body.idempotencyKey}, scope: {decisionHash: hash}});
    if (call.path === '/discovery-recovery/identity-correct') { if (execute === 'lost') throw new Error('lost'); if (execute === 'hang') return new Promise(() => {}); return reply(execute, execute.status || (execute.state === 'applied' ? 200 : 409)); }
    if (call.path === '/discovery-recovery/revoke-preview') return reply({pin: 'pin-2'});
    if (call.path === '/discovery-recovery/revoke-confirm') return reply({confirmation: {}});
    if (call.path === '/discovery-recovery/revoke-execute') return reply({state: 'applied'});
    throw new Error('unexpected ' + call.path);
  };
  const timers = [];
  const context = vm.createContext({setTimeout: (run, ms) => { timers.push({run, ms}); return timers.length; }, clearTimeout() {}, URL, URLSearchParams, fetch, Intl, console, crypto: globalThis.crypto, document: {querySelector: () => garden}, FormData: class { constructor(target) { this.target = target; } get() { return this.target.q; } },
    localStorage: {getItem: key => store.get(key) ?? null, setItem: (key, value) => store.set(key, value)}});
  vm.runInContext(script, context);
  const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)); };
  const click = async (name, value) => {
    assert.ok(garden.innerHTML.includes(value === undefined ? name : `${name}="${value}"`), `no ${name}=${value} on screen`);
    listeners.click({target: {closest: selector => selector === `[${name}]` ? {getAttribute: () => value} : null}});
    await settle();
  };
  const type = async q => { listeners.submit({preventDefault() {}, target: {q}}); await settle(); };
  await settle();
  const count = path => sent.filter(call => call.path === path).length;
  const writes = () => sent.filter(call => call.method === 'POST');
  const timeout = async () => { timers.at(-1).run(); await settle(); };
  return {sent, store, scrolled, click, type, count, writes, timeout, html: () => garden.innerHTML};
}

const rows = [row('a|2013', 'Дом', 2013), row('b|', 'Война', null, 'same'), row('c|2020', 'Шоу', 2020, 'title')];
const cards = {
  'a|2013': answer('Дом', 2013, [film('1', 'Дом 2', 2013, 89), film('2', 'Дом', 2003, 89)]),
  'b|': answer('Война', null, [film('3', 'Война', 2002, 89), film('4', 'Война', 2015, 89, 'film_absent')]),
  'c|2020': answer('Шоу', 2020, []),
};

// One window, one candidates read, a plain question, the reason, the links; nothing is written by looking.
{
  const page = await boot({rows, cards});
  assert.deepEqual([page.count('/limb/stuck'), page.count('/limb/candidates'), page.sent.length], [1, 1, 2]);
  const html = page.html();
  assert.match(html, /Это тот же фильм\?/);
  assert.match(html, /Не сходится год: в программе 2013, у фильма 2003/);
  assert.ok(html.includes('https://www.google.com/search?q=' + encodeURIComponent('Дом 2013 фильм')));
  assert.ok(html.includes('themoviedb.org/search/movie?query=') && html.includes('letterboxd.com/search/films/'));
  assert.match(html, /data-pick="2"/, 'the exact title is offered before the other one');
  assert.doesNotMatch(html, /data-pick="1"|<b>x<\/b>|no_confident_match|contradicted|film_absent|a\|2013/, 'one guess, no dead button, escaped text, no codes');

  // «Это он»: the existing pair, once; then the next card with one more read.
  await page.click('data-pick', '2');
  assert.deepEqual(page.writes().map(call => call.path), ['/discovery-recovery/identity-confirm', '/discovery-recovery/identity-correct']);
  assert.deepEqual([page.writes()[0].body.tmdbId, page.writes()[0].body.manualChoice, page.writes()[0].body.pin], ['2', true, 'pin-1']);
  assert.equal(page.count('/limb/candidates'), 2);
  assert.match(page.html(), /<b>1<\/b> из 10/);
  // Several of one title and no year: side by side, the absent one says it will be added (ADR 0313), the shared title is warned about.
  assert.match(page.html(), /Какой из них показывают\?/);
  assert.match(page.html(), /data-pick="3"[\s\S]*Нет в каталоге: добавлю[\s\S]*data-pick="4"/);
  assert.match(page.html(), /Года в программе нет/);

  // Undo revokes the saved assignment and brings the card back.
  await page.click('data-undo', 'a|2013');
  assert.deepEqual(page.writes().slice(2).map(call => call.path), ['/discovery-recovery/revoke-confirm', '/discovery-recovery/revoke-execute']);
  assert.match(page.html(), /Это тот же фильм\?/);
  assert.match(page.html(), /<b>0<\/b> из 10/);

  // «Позже» stays in the browser; an empty search offers only what works; the clean screen ends the bed.
  const before = page.writes().length;
  await page.click('data-act', 'later');
  await page.click('data-act', 'later');
  assert.match(page.html(), /Какой это фильм\?/);
  assert.match(page.html(), /жми «Позже»/);
  assert.doesNotMatch(page.html(), /data-pick/);
  assert.match(page.html(), /data-act="notfilm"/);
  await page.click('data-act', 'later');
  assert.match(page.html(), /Клумба чистая/);
  assert.match(page.html(), /0 с фильмом · 0 не фильм · 3 отложено/);
  assert.equal(page.writes().length, before);
  assert.deepEqual(JSON.parse(page.store.get('limb-later')), ['a|2013', 'b|', 'c|2020']);
  assert.equal(page.count('/limb/stuck'), 1, 'the window is read once for the whole bed');
}

// A removed film is named as removed, never as absent from the catalogue; it is not chosen, and it can be brought back from the card.
{
  const removed = {...film('9', 'Дом', 2013, 89, 'film_removed'), removedFilmId: 'film:tmdb:9'};
  const page = await boot({rows, cards: {...cards, 'a|2013': answer('Дом', 2013, [removed])}});
  assert.match(page.html(), /Этот фильм убран из каталога/);
  assert.doesNotMatch(page.html(), /ещё нет в каталоге|data-pick/);
  await page.click('data-act', 'other');
  assert.match(page.html(), /Убран из каталога[\s\S]*data-back-film="film:tmdb:9"/);
  assert.doesNotMatch(page.html(), /добавится в каталог|data-choose/);
  await page.click('data-back-film', 'film:tmdb:9');
  assert.deepEqual(page.writes().map(call => [call.path, call.body.action]), [['/films/film%3Atmdb%3A9/removal', 'restore']]);
}

// Restoring from the owner's own search keeps that search, and only the button beside the film is drawn.
{
  const removed = {...film('9', 'Старый дом', 2013, 89, 'film_removed'), removedFilmId: 'film:tmdb:9'};
  const page = await boot({rows, cards});
  await page.click('data-act', 'other');
  cards['a|2013'] = answer('Дом', 2013, [removed]);
  await page.type('Старый дом');
  assert.equal(page.html().match(/Вернуть в каталог/g).length, 1);
  await page.click('data-back-film', 'film:tmdb:9');
  assert.deepEqual(page.sent.filter(call => call.path === '/limb/candidates').map(call => call.params.get('q') || ''), ['', 'Старый дом', 'Старый дом']);
  assert.match(page.html(), /Нашёл по твоему запросу[\s\S]*Старый дом/);
  cards['a|2013'] = answer('Дом', 2013, [film('1', 'Дом 2', 2013, 89), film('2', 'Дом', 2003, 89)]);
}

// Postponed rows of an earlier visit are skipped; «Другой» and a pasted link stay reads; a series link sends nothing.
{
  const page = await boot({rows, cards, later: ['b|']});
  await page.click('data-act', 'other');
  assert.deepEqual(page.scrolled, ['.wz-top start'], 'step 1 opens at its header');
  assert.match(page.html(), /Выбери фильм[\s\S]*Ответ запомнится для всех показов[\s\S]*В программе/);
  assert.match(page.html(), /data-choose="2"[\s\S]*data-choose="1"/, 'every variant beside the programme, the first guess too');
  assert.doesNotMatch(page.html(), /data-pick/);
  const reads = page.count('/limb/candidates');
  await page.type('https://www.themoviedb.org/tv/1399');
  assert.match(page.html(), /Это ссылка на сериал/);
  assert.equal(page.count('/limb/candidates'), reads);
  await page.type('https://www.themoviedb.org/movie/2-dom?language=ru');
  assert.equal(page.sent.at(-1).params.get('q'), 'https://www.themoviedb.org/movie/2');
  await page.click('data-act', 'back');
  await page.click('data-act', 'later');
  assert.match(page.html(), /Какой это фильм\?/, 'the postponed row is not shown again');
}

// «Другой» writes only from its second step: choosing shows what will be written, «Назад» keeps the choice list.
{
  const cardsTwo = {'a|2013': answer('Дом', 2013, [film('1', 'Дом 2', 2013, 89), film('9', 'Дом', 2003, 120, 'film_absent'), film('5', 'Дом', 2013, 89, 'already_current')])};
  const page = await boot({rows: [rows[0]], cards: cardsTwo});
  await page.click('data-act', 'other');
  assert.doesNotMatch(page.html(), /data-choose="5"/);
  assert.match(page.html(), /Уже привязан/);
  await page.click('data-choose', '9');
  assert.match(page.html(), /Ты выбираешь[\s\S]*Год расходится: в программе 2013, у фильма 2003\. Длина расходится: в программе 89 мин, у фильма 120\. Фильм добавится в каталог\.[\s\S]*data-pick="9"[^>]*>Записать для всех показов/);
  assert.deepEqual([page.sent.length, page.writes().length], [2, 0]);
  await page.click('data-act', 'back');
  assert.match(page.html(), /data-choose="9"/);
  assert.equal(page.sent.length, 2);
  await page.click('data-choose', '9');
  await page.click('data-pick', '9');
  assert.deepEqual(page.writes().map(call => [call.path, call.body.tmdbId]), [['/discovery-recovery/identity-confirm', '9'], ['/discovery-recovery/identity-correct', undefined]]);
}

// The second step keeps the progress of the write; a record that changed goes back to the choice.
{
  const slow = await boot({rows: [rows[0]], cards, execute: 'hang'});
  await slow.click('data-act', 'other');
  await slow.click('data-choose', '2');
  await slow.click('data-pick', '2');
  assert.match(slow.html(), /class="wz-back" data-act="back" disabled[\s\S]*is-chosen[\s\S]*aria-busy="true" disabled><i class="gd-spin" aria-hidden="true"><\/i>Запоминаю…[\s\S]*class="gd-progress"/);
  const stale = await boot({rows: [rows[0]], cards, hash: 'hash-2'});
  await stale.click('data-act', 'other');
  await stale.click('data-choose', '2');
  await stale.click('data-pick', '2');
  assert.match(stale.html(), /успела измениться[\s\S]*data-choose="2"/);
  assert.equal(stale.count('/discovery-recovery/identity-correct'), 0);
}

// What the field answers: a film found apart from the earlier ones, nothing, links that are no film, a search that fails.
{
  const all = {'a|2013': answer('Дом', 2013, [film('2', 'Дом', 2003, 89)])};
  const page = await boot({rows: [rows[0]], cards: all});
  await page.click('data-act', 'other');
  all['a|2013'] = answer('Дом', 2013, [film('7', 'Хата', 2013, 89)]);
  await page.type('https://www.themoviedb.org/movie/7');
  assert.match(page.html(), /Нашёл по твоей ссылке[\s\S]*data-choose="7"[\s\S]*Были раньше[\s\S]*data-choose="2"/);
  await page.type('https://letterboxd.com/film/dom/');
  assert.match(page.html(), /Ссылка на Letterboxd не подходит[\s\S]*Были раньше/);
  all['a|2013'] = answer('Дом', 2013, []);
  await page.type('изба');
  assert.match(page.html(), /По «изба» ничего не нашлось[\s\S]*Google/);
  all['a|2013'] = answer('Дом', 2013, [], {searchFailed: true});
  await page.type('изба');
  assert.match(page.html(), /Поиск сейчас не отвечает[\s\S]*Нажми «Найти»[\s\S]*data-choose="2"/);
  assert.equal(page.writes().length, 0);
}

// The channels under «В программе»: three names, the rest behind «ещё N», on the answer card and on both steps of «Другой».
{
  const card = answer('Дом', 2013, [film('2', 'Дом', 2003, 89)]);
  card.programme.channels = ['Первый', 'Кино <HD>', 'Мир', 'Дом кино', 'Ретро'];
  const page = await boot({rows: [rows[0]], cards: {'a|2013': card}});
  // Two names, then the third (hidden on a phone by the stylesheet) and the rest; each width has its own count.
  const shown = /gd-channels">Каналы: <b>Первый, Кино &lt;HD&gt;<\/b><span class="gd-third">, <b>Мир<\/b><\/span><span hidden>, <b>Дом кино, Ретро<\/b><\/span> <button type="button" data-channels="1"><i class="is-wide">ещё 2<\/i><i class="is-narrow">ещё 3</;
  assert.match(page.html(), shown);
  await page.click('data-act', 'other');
  assert.match(page.html(), shown);
  await page.click('data-choose', '2');
  assert.match(page.html(), shown);
}

// A film found by the field of a card without candidates is checked before it is written; on the card and the grid the scope comes first.
{
  const all = {'c|2020': answer('Шоу', 2020, []), 'b|': cards['b|']};
  const page = await boot({rows: [rows[2]], cards: all});
  all['c|2020'] = answer('Шоу', 2020, [film('8', 'Шоу', 2020, 89)]);
  await page.type('https://www.themoviedb.org/movie/8');
  assert.match(page.html(), /Ответ запомнится для всех показов[\s\S]*data-choose="8"/);
  assert.doesNotMatch(page.html(), /data-pick/);
  await page.click('data-choose', '8');
  assert.match(page.html(), /Ты выбираешь[\s\S]*data-pick="8"/);
  assert.equal(page.writes().length, 0);
  await page.click('data-act', 'back');
  await page.click('data-act', 'back');
  assert.match(page.html(), /Какой это фильм\?/);
  const grid = await boot({rows: [rows[1]], cards: all});
  assert.match(grid.html(), /Ответ запомнится для всех показов[\s\S]*Какой из них[\s\S]*data-pick="3"/);
  assert.equal(grid.html().split('gd-scope').length, 2, 'one plate, at the top only');
}

// The card's own search failed: a typed search and «Назад» leave «Ещё раз» in place.
{
  const all = {'c|2020': answer('Шоу', 2020, [], {searchFailed: true})};
  const page = await boot({rows: [rows[2]], cards: all});
  all['c|2020'] = answer('Шоу', 2020, []);
  await page.type('шоу');
  await page.click('data-act', 'back');
  assert.match(page.html(), /Поиск не отвечает[\s\S]*data-act="retry"/);
}

// A film that is not in the catalogue (ADR 0313): «Это он» adds it; «Отменить» revokes and then removes the added film.
{
  const cardsAbsent = {'a|2013': answer('Дом', 2013, [film('9', 'Дом', 2013, 89, 'film_absent')])};
  const page = await boot({rows: [rows[0]], cards: cardsAbsent, execute: {state: 'applied', receipt: {filmAdded: true}}});
  assert.match(page.html(), /ещё нет в каталоге[\s\S]*добавлю его[\s\S]*data-pick="9"/);
  await page.click('data-pick', '9');
  assert.match(page.html(), /добавлен в каталог/);
  await page.click('data-undo', 'a|2013');
  assert.deepEqual(page.writes().slice(2).map(call => call.path), ['/discovery-recovery/revoke-confirm', '/discovery-recovery/revoke-execute', '/discovery-recovery/added-film-remove']);
  assert.equal(page.writes().at(-1).body.requestId, page.writes()[1].body.confirmation.idempotencyKey);
  assert.doesNotMatch(page.html(), /остался в каталоге|Неизвестно/);
  // A refused removal and a lost answer are said; the link stays revoked and nothing is repeated.
  for (const [remove, message] of [[{result: 'refused', reasons: ['other_answer']}, /остался в каталоге: на него ссылается ещё один твой ответ/], ['lost', /Неизвестно, убран ли фильм/]]) {
    const kept = await boot({rows: [rows[0]], cards: cardsAbsent, execute: {state: 'applied', receipt: {filmAdded: true}}, remove});
    await kept.click('data-pick', '9');
    await kept.click('data-undo', 'a|2013');
    assert.match(kept.html(), message);
    assert.equal(kept.count('/discovery-recovery/added-film-remove'), 1);
    assert.match(kept.html(), /<b>0<\/b> из 10/);
  }
  // An answer that added nothing is only revoked.
  const plain = await boot({rows: [rows[0]], cards: cardsAbsent});
  await plain.click('data-pick', '9');
  await plain.click('data-undo', 'a|2013');
  assert.equal(plain.count('/discovery-recovery/added-film-remove'), 0);
}

// A refusal at confirm is explained; a removed film is offered back and nothing else is written.
for (const [reason, message, restore] of [['policy_excluded', /Документальные фильмы и концерты/, false], ['film_removed', /сначала верни/, true]]) {
  const page = await boot({rows: [rows[0]], cards, confirm: {error: 'not_eligible', reason, filmId: 'film:tmdb:2'}});
  await page.click('data-pick', '2');
  assert.match(page.html(), message);
  assert.equal(page.count('/discovery-recovery/identity-correct'), 0);
  assert.equal(page.html().includes('data-act="unremove"'), restore);
  if (restore) {
    await page.click('data-act', 'unremove');
    assert.deepEqual([page.writes().at(-1).path, page.writes().at(-1).body.action], ['/films/film%3Atmdb%3A2/removal', 'restore']);
    assert.doesNotMatch(page.html(), /сначала верни/);
  }
}

// The film whose overview repeats the programme's description is the one offered, whatever title, year and length say.
{
  const text = 'Молодая женщина возвращается в родной город и находит старые письма своего отца о войне';
  const described = {...film('7', 'Другое название', 1990, 120), overview: text + '.'};
  const card = answer('Дом', 2013, [film('1', 'Дом', 2013, 89), described]);
  card.programme.description = 'Драма. ' + text + ', а потом уезжает.';
  const page = await boot({rows: [rows[0]], cards: {'a|2013': card}});
  assert.match(page.html(), /✓ описание[\s\S]*data-pick="7"[^>]*>Это он/);
  assert.doesNotMatch(page.html(), /data-pick="1"/);
  assert.equal(page.count('/limb/candidates'), 1, 'no extra read');
}

// The marked list reads one window and takes a mark back.
{
  const page = await boot({rows: [rows[0]], cards});
  await page.click('data-act', 'marked');
  assert.match(page.html(), /Отмечены «не фильм»[\s\S]*Шоу/);
  await page.click('data-restore', 'd|');
  assert.deepEqual([page.writes()[0].body.key, page.writes()[0].body.expectedDecisionHash, page.writes()[0].body.notFilm], ['d|', 'hash-d', false]);
  assert.match(page.html(), /Отмеченных нет/);
  await page.click('data-act', 'marked-close');
  assert.match(page.html(), /Это тот же фильм\?/);
}

// An unknown outcome survives a visit to the marked list: that card does not come back with its buttons.
for (const action of ['pick', 'notfilm']) {
  const page = await boot({rows: [rows[0]], cards, execute: 'lost', marked: {rows: [], next: 'k'}});
  if (action === 'pick') await page.click('data-pick', '2');
  else await page.click('data-act', 'notfilm');
  const writes = page.writes().length;
  await page.click('data-act', 'marked');
  assert.match(page.html(), /Пока ничего не нашлось[\s\S]*Показать ещё/);
  await page.click('data-act', 'marked-close');
  assert.doesNotMatch(page.html(), /data-pick|data-act="notfilm"/);
  assert.match(page.html(), /Ничего не застряло/);
  assert.equal(page.writes().length, writes);
}

// «Не фильм» is one write; «Отменить» reverses it with the hash that write answered. A lost answer is not repeated.
{
  const page = await boot({rows: [rows[2], rows[0]], cards});
  await page.click('data-act', 'notfilm');
  assert.deepEqual(page.writes().map(call => [call.path, call.body.key, call.body.expectedDecisionHash, call.body.notFilm]), [['/discovery-recovery/not-film', 'a|2013', 'hash-1', true]]);
  assert.match(page.html(), /<b>1<\/b> из 10/);
  await page.click('data-undo', 'a|2013');
  assert.deepEqual([page.writes()[1].body.expectedDecisionHash, page.writes()[1].body.notFilm], ['hash-marked', false]);
  assert.match(page.html(), /<b>0<\/b> из 10/);
  const lost = await boot({rows: [rows[0]], cards, execute: 'lost'});
  await lost.click('data-act', 'notfilm');
  assert.match(lost.html(), /Неизвестно, сохранилось ли/);
  assert.equal(lost.writes().length, 1);
  assert.doesNotMatch(lost.html(), /data-act="notfilm"/);
}

// A busy programme check keeps the card; a lost answer is not repeated and not counted.
for (const [execute, message] of [[{refusal: 'lease_held'}, /Занято/], ['lost', /Неизвестно, сохранилось ли/], [{refusal: 'storage_unavailable', status: 503}, /Неизвестно, сохранилось ли/]]) {
  const page = await boot({rows: [rows[0]], cards, execute});
  await page.click('data-pick', '2');
  assert.match(page.html(), message);
  assert.doesNotMatch(page.html(), /class="is-done"|data-undo/);
  if (execute === 'lost' || execute.status === 503) {
    assert.doesNotMatch(page.html(), /data-pick/);
    await page.click('data-act', 'drop');
    assert.match(page.html(), /Ничего не застряло/);
  } else assert.match(page.html(), /data-pick="2"/);
}

// A candidates read that fails keeps the card: try again or postpone, nothing is written.
{
  const page = await boot({rows: [rows[0]], cards: {}});
  assert.match(page.html(), /Не получилось прочитать запись/);
  assert.match(page.html(), /data-act="retry"[\s\S]*data-act="later"/);
  await page.click('data-act', 'retry');
  assert.deepEqual([page.count('/limb/candidates'), page.writes().length], [2, 0]);
}

// A record that changed since the card was read is not assigned: the card is read again.
{
  const page = await boot({rows: [rows[0]], cards, hash: 'hash-2'});
  await page.click('data-pick', '2');
  assert.equal(page.count('/discovery-recovery/identity-correct'), 0);
  assert.equal(page.count('/limb/candidates'), 2);
  assert.match(page.html(), /успела измениться/);
}

// Ready rows come first, whatever their group.
{
  const page = await boot({rows: [rows[0], {...rows[2], ready: true}], cards});
  assert.equal(page.sent[1].params.get('key'), 'c|2020');
}

// Empty windows are walked at most two at a time, then only on request.
{
  let n = 0;
  const page = await boot({cards, stuck: () => ({ok: true, status: 200, json: async () => ({rows: [], next: 'k' + ++n})})});
  assert.equal(page.count('/limb/stuck'), 2);
  await page.click('data-act', 'more');
  assert.equal(page.count('/limb/stuck'), 4);
}

// «А это тоже он?»: after «Это он» one preview, then the similar records one at a time, each its own single assignment with undo.
{
  const proof = (key, title, decision = {status: 'needs_verification'}, selectable = true) => ({key, selectable, observation: {title, year: null}, decision});
  const similar = [proof('a|2013', 'Дом'), proof('e|', 'Дом (VOSE)'), proof('f|', 'Дом шоу', {status: 'excluded_nonfilm'}), proof('g|', 'Дом 3', {status: 'verified'}), proof('h|', 'Дом 4', {}, false), proof('i|', 'Домик')];
  const asked = {programme: {title: 'Дом (VOSE)', year: null, minutes: [106], description: null, categories: []}, decisionHash: 'hash-1', candidates: [film('2', 'Дом', 2003, 104)], searchFailed: false};
  const queued = row('j|', 'Дом, серия', null, 'title');
  const all = {...cards, 'e|': asked, 'i|': {...asked, candidates: [film('2', 'Дом', 2003, 104, 'already_current')]}, 'j|': asked};
  const page = await boot({rows: [rows[0], queued], cards: all, similar});
  await page.click('data-pick', '2');
  assert.equal(page.count('/discovery-recovery/group-preview'), 1);
  assert.equal(page.sent.find(call => call.path === '/discovery-recovery/group-preview').params.get('tmdbId'), '2');
  // The row already read by this tab comes first; its film is asked for by id, never searched.
  assert.match(page.html(), /А это тоже он\?/);
  assert.equal(page.sent.at(-1).params.get('key'), 'j|');
  assert.equal(page.sent.at(-1).params.get('q'), 'https://www.themoviedb.org/movie/2');
  assert.match(page.html(), /data-pick="2"[\s\S]*data-act="other"[\s\S]*data-act="notfilm"[\s\S]*data-act="later"/);
  await page.click('data-pick', '2');
  assert.equal(page.sent.at(-1).params.get('key'), 'e|');
  assert.equal(page.writes().length, 4, 'one ordinary confirm and execute per answer');
  assert.equal(page.count('/discovery-recovery/group-preview'), 1, 'one preview per chain');
  // «Другой» searches this record once; «Назад» returns to the same question.
  const before = page.scrolled.length;
  await page.click('data-act', 'other');
  assert.deepEqual(page.scrolled.slice(before), ['.wz-top start']);
  assert.equal(page.sent.at(-1).params.get('q'), null);
  await page.click('data-act', 'back');
  assert.match(page.html(), /А это тоже он\?/);
  // The next one already has this film: dropped without a question; a not-film, verified or refused row was never queued.
  await page.click('data-pick', '2');
  assert.deepEqual(page.sent.filter(call => call.path === '/limb/candidates').map(call => call.params.get('key')).filter(key => 'fgh'.includes(key[0])), []);
  assert.match(page.html(), /3 с фильмом · 0 не фильм · 0 отложено/);
  assert.doesNotMatch(page.html(), /А это тоже он\?/);
}

// Taking the first answer back drops its questions.
{
  const similar = [{key: 'e|', selectable: true, observation: {title: 'Дом (VOSE)', year: null}, decision: {status: 'needs_verification'}}];
  const page = await boot({rows: [rows[0]], cards: {...cards, 'e|': answer('Дом (VOSE)', null, [film('2', 'Дом', 2003, 89)])}, similar});
  await page.click('data-pick', '2');
  assert.match(page.html(), /А это тоже он\?/);
  await page.click('data-undo', 'a|2013');
  assert.match(page.html(), /Это тот же фильм\?/);
  await page.click('data-act', 'later');
  assert.match(page.html(), /Клумба чистая/);
}

// A film that cannot be read keeps the question and the queued row; other refusals are shown, not dropped.
{
  const near = row('j|', 'Дом, серия', null, 'title');
  const unread = answer('Дом, серия', null, []);
  const page = await boot({rows: [rows[0], near], cards: {...cards, 'j|': unread}, similar: []});
  await page.click('data-pick', '2');
  assert.match(page.html(), /Не получилось прочитать запись/);
  assert.match(page.html(), /data-act="retry"[\s\S]*data-act="later"/);
  unread.candidates.push(film('2', 'Дом', 2003, 89, 'film_not_movie'));
  await page.click('data-act', 'retry');
  assert.match(page.html(), /А это тоже он\?[\s\S]*Привязать нельзя/);
}

// Only a format suffix is silent: «Дом 2» is warned about, «Дом (VOSE)» is not.
for (const [title, warned] of [['Дом 2', true], ['Дом (VOSE)', false], ['Дом (HD) (VOSE)', false], ['Дом (2)', true]]) {
  const similar = [{key: 'e|', selectable: true, observation: {title, year: null}, decision: {status: 'needs_verification'}}];
  const page = await boot({rows: [rows[0]], cards: {...cards, 'e|': answer(title, null, [film('2', 'Дом', 2003, 89)])}, similar});
  await page.click('data-pick', '2');
  assert.equal(/Название не совпадает в точности/.test(page.html()), warned, title);
  assert.equal(/≠ название/.test(page.html()), warned, title);
}

// A slow preview blocks nothing: the answer and «Отменить» are on screen at once, and the wait ends by itself.
{
  const page = await boot({rows: [rows[0], rows[2]], cards, similar: 'hang'});
  await page.click('data-pick', '2');
  assert.match(page.html(), /<b>1<\/b> из 10[\s\S]*Ищу похожие записи[\s\S]*data-undo="a\|2013"/);
  await page.timeout();
  assert.match(page.html(), /Какой это фильм\?/);
  const undone = await boot({rows: [rows[0], rows[2]], cards, similar: 'hang'});
  await undone.click('data-pick', '2');
  await undone.click('data-undo', 'a|2013');
  assert.match(undone.html(), /Это тот же фильм\?/);
  const reads = undone.count('/limb/candidates');
  await undone.timeout();
  assert.equal(undone.count('/limb/candidates'), reads, 'the late preview changes nothing');
}

// A follow-up taken back returns as an ordinary card, not as a question about the revoked film.
{
  const similar = [{key: 'e|', selectable: true, observation: {title: 'Дом (VOSE)', year: null}, decision: {status: 'needs_verification'}}];
  const page = await boot({rows: [rows[0]], cards: {...cards, 'e|': answer('Дом (VOSE)', null, [film('2', 'Дом', 2003, 89)])}, similar});
  await page.click('data-pick', '2');
  await page.click('data-pick', '2');
  await page.click('data-undo', 'e|');
  assert.doesNotMatch(page.html(), /А это тоже он\?/);
  assert.equal(page.sent.filter(call => call.path === '/limb/candidates').at(-1).params.get('q'), null);
}

// The postponed records are offered under every card, next to the two lists, without a read of their own; they come first.
{
  const page = await boot({rows, cards: {...cards, 'b|': answer('Шоу', null, [])}, later: ['b|']});
  assert.match(page.html(), /<p class="gd-lists">.*Мои ответы.*Отмеченные «не фильм».*data-act="restore">Вернуть отложенные \(1\)<\/button><\/p>/);
  assert.equal(page.html().split('data-act="restore"').length, 2);
  await page.click('data-act', 'restore');
  assert.equal(page.sent.filter(call => call.path === '/limb/candidates').at(-1).params.get('key'), 'b|');
  assert.doesNotMatch(page.html(), /data-act="restore"/);
  assert.equal(page.writes().length, 0);
}

// A postponed question whose first answer was then taken back returns as an ordinary record.
{
  const similar = [{key: 'e|', selectable: true, observation: {title: 'Дом (VOSE)', year: null}, decision: {status: 'needs_verification'}}];
  const page = await boot({rows: [rows[0]], cards: {...cards, 'e|': answer('Дом (VOSE)', null, [film('2', 'Дом', 2003, 89)])}, similar});
  await page.click('data-pick', '2');
  await page.click('data-act', 'later');
  await page.click('data-undo', 'a|2013');
  await page.click('data-act', 'later');
  await page.click('data-act', 'restore');
  assert.doesNotMatch(page.html(), /А это тоже он\?/);
}

// The marked list opened while the preview is read (a full bed) is not left at «Читаю…».
{
  const many = Array.from({length: 10}, (_, index) => row(`m${index}|`, 'Дом', null));
  const full = await boot({rows: [...many.slice(0, 9).map(item => ({...item, key: 'n' + item.key, title: 'Шоу' + item.key})), rows[0]], cards: {...cards, ...Object.fromEntries(many.map(item => ['n' + item.key, answer('Шоу', null, [])]))}, similar: 'hang'});
  for (let index = 0; index < 9; index++) await full.click('data-act', 'later');
  await full.click('data-pick', '2');
  await full.click('data-act', 'marked');
  await full.timeout();
  assert.match(full.html(), /Отмечены «не фильм»[\s\S]*Шоу/);
  assert.doesNotMatch(full.html(), /Читаю/);
  await full.click('data-act', 'marked-close');
  assert.match(full.html(), /Клумба чистая/);
}

// While a write runs, the pressed button says what it is doing, the others are disabled and a slow request is named; nothing extra is sent.
for (const [refusal, label] of [['film_absent', 'Добавляю фильм…'], [null, 'Запоминаю…']]) {
  const page = await boot({rows: [rows[0]], cards: {'a|2013': answer('Дом', 2013, [film('9', 'Дом', 2013, 89, refusal)])}, execute: 'hang'});
  await page.click('data-pick', '9');
  assert.match(page.html(), new RegExp(`data-pick="9" aria-busy="true" disabled><i class="gd-spin" aria-hidden="true"></i>${label}`));
  assert.match(page.html(), /gd-guess is-chosen[\s\S]*data-act="other" disabled[\s\S]*data-act="notfilm" disabled[\s\S]*class="gd-progress" role="status"/);
  assert.doesNotMatch(page.html(), /Дольше обычного/);
  const sent = page.sent.length;
  await page.timeout();
  assert.match(page.html(), /Дольше обычного. Жду, пока освободится запись/);
  assert.equal(page.sent.length, sent);
}

// «Мои ответы»: one read, day groups, «Показать ещё» and search without requests, revoke confirmed and answered in the same row.
{
  const at = days => new Date(Date.now() - days * 86400000).toISOString();
  const list = Array.from({length: 25}, (_, index) => ({key: `k${index}|2001`, requestId: 'request-' + String(index).padStart(12, '0'), tmdbId: String(index + 1), at: at(index < 2 ? 0 : 1),
    filmAdded: index === 0, title: `Передача ${index}`, film: index === 1 ? null : {title: `Фильм ${index}`, year: 2001}}));
  const reads = {answers: {answers: list, truncated: false, hold: null}, rows, cards};
  const open = async extra => { const page = await boot({...reads, ...extra}); await page.click('data-act', 'answers'); return page; };
  const page = await open();
  let html = page.html();
  assert.deepEqual([page.count('/limb/answers'), page.writes().length], [1, 0]);
  assert.match(html, /Мои ответы<\/h2><span class="gd-ans-count">25</);
  assert.ok(html.indexOf('Сегодня') < html.indexOf('Передача 1<') && html.indexOf('Передача 1<') < html.indexOf('Вчера'));
  assert.match(html, /TMDB 2</, 'a film outside the catalogue is named by its id');
  assert.match(html, /Показать ещё 5/);
  assert.doesNotMatch(html, /Передача 20<|Отмеченные «не фильм»/);
  // Title, arrow and film are one inline line of text, a change read left to right.
  assert.match(html, /<b>Передача 0<\/b> <span><span aria-hidden="true">→<\/span>&nbsp;<a [^>]+>Фильм 0 \(2001\)<\/a><\/span>/);
  await page.click('data-act', 'answers-more');
  assert.match(page.html(), /Передача 24</);
  // Asked first; «Нет» writes nothing; then the existing preview, confirm and execute, and the added film is removed.
  await page.click('data-ask', list[0].requestId);
  assert.match(page.html(), /Связь снимется, а добавленный фильм уберётся из каталога/);
  await page.click('data-act', 'answer-no');
  await page.click('data-ask', list[0].requestId);
  assert.equal(page.writes().length, 0);
  await page.click('data-revoke', list[0].requestId);
  assert.deepEqual(page.writes().map(call => call.path), ['/discovery-recovery/revoke-confirm', '/discovery-recovery/revoke-execute', '/discovery-recovery/added-film-remove']);
  assert.match(page.html(), /✓ Отозвано, фильм убран из каталога/);
  assert.doesNotMatch(page.html(), new RegExp(`data-ask="${list[0].requestId}"`));
  assert.equal(page.count('/limb/answers'), 1);
  await page.click('data-act', 'answers-close');
  assert.match(page.html(), /data-act="answers"/);

  const kept = await open({remove: {result: 'refused', reasons: ['rating']}});
  await kept.click('data-ask', list[0].requestId);
  await kept.click('data-revoke', list[0].requestId);
  assert.match(kept.html(), /✓ Связь снята, но фильм остался в каталоге: у него есть твоя оценка/);

  // A paused programme refuses the button, as every other write of the page.
  const paused = await open({answers: {answers: list, truncated: false, hold: {kind: 'epg'}}});
  assert.match(paused.html(), /Обновляется программа передач/);
  assert.match(paused.html(), new RegExp(`data-ask="${list[0].requestId}" disabled`));

  const failed = await open({answers: null});
  assert.match(failed.html(), /Не удалось прочитать список/);
}
console.log('admin-limb-garden: ok');
// The EPG-priority pause (ADR 0135): said before anything is pressed, the writing buttons off, looking and «Позже» still work, and the line leaves by itself.
{
  const TEXT = /Обновляется программа передач, ответы принимаются после её выхода/;
  let hold = {kind: 'epg'};
  const list = call => ({ok: true, status: 200, json: async () => call.params.get('state') ? {hold} : {rows, next: null, hold}});
  const held = Object.fromEntries(Object.entries(cards).map(([key, card]) => [key, {...card, hold}]));
  const page = await boot({rows, cards: held, stuck: list});
  assert.match(page.html(), TEXT);
  assert.match(page.html(), /data-pick="2"[^>]* disabled/);
  assert.match(page.html(), /data-act="notfilm"[^>]* disabled/);
  assert.doesNotMatch(page.html(), /data-act="(other|later|recheck)"[^>]* disabled/);
  // «Другой» and the choice of a film are looking; only the write on the second step is off.
  await page.click('data-act', 'other');
  assert.match(page.html(), /class="wz-top"[\s\S]*class="gd-pause"/, 'under the header the page scrolls to');
  await page.click('data-choose', '2');
  assert.match(page.html(), /class="wz-top"[\s\S]*class="gd-pause"/);
  assert.equal(page.html().match(/class="gd-pause"/g).length, 1);
  assert.match(page.html(), /data-pick="2"[^>]* disabled/);
  // «Проверить» is one read of the state alone; while the pause holds nothing changes, and after it the buttons are back on the same step.
  await page.click('data-act', 'recheck');
  assert.deepEqual([page.count('/limb/stuck'), page.sent.at(-1).params.get('state'), page.count('/limb/candidates')], [2, '1', 1]);
  assert.match(page.html(), TEXT);
  hold = null;
  await page.click('data-act', 'recheck');
  assert.doesNotMatch(page.html(), TEXT);
  assert.match(page.html(), /Записать для всех показов/);
  assert.doesNotMatch(page.html(), /data-pick="2"[^>]* disabled/);
  assert.equal(page.writes().length, 0);
}
// The pause starts mid-session: the refusal says the same thing, not «Занято». Real contention keeps «Занято».
for (const paused of [true, false]) {
  const list = call => ({ok: true, status: 200, json: async () => call.params.get('state') ? {hold: paused ? {kind: 'epg'} : null} : {rows, next: null, hold: null}});
  const page = await boot({rows, cards, stuck: list, execute: {error: 'lease_held', refusal: 'lease_held', status: 409}});
  await page.click('data-pick', '2');
  assert.equal(/Занято/.test(page.html()), !paused);
  assert.equal(/Обновляется программа передач, ответы принимаются после её выхода\. Ничего не изменено\./.test(page.html()), paused);
  assert.equal(/data-pick="2"[^>]* disabled/.test(page.html()), paused);
}
// A «Проверить» that got no answer says so and keeps the hold; the next good one clears both.
{
  let answer = 'down';
  const stuck = call => !call.params.get('state') ? {ok: true, status: 200, json: async () => ({rows, next: null, hold: {kind: 'epg'}})}
    : answer === 'down' ? {ok: false, status: 503, json: async () => ({error: 'storage_unavailable'})} : {ok: true, status: 200, json: async () => ({hold: null})};
  const page = await boot({rows, cards: {'a|2013': {...cards['a|2013'], hold: {kind: 'epg'}}}, stuck});
  await page.click('data-act', 'recheck');
  assert.match(page.html(), /Проверить не получилось/);
  assert.match(page.html(), /data-pick="2"[^>]* disabled/);
  answer = 'up';
  await page.click('data-act', 'recheck');
  assert.doesNotMatch(page.html(), /Проверить не получилось|gd-pause/);
}
console.log('admin-limb-garden pause: ok');


// A film TMDB names no length for says so beside the other marks; a real mismatch keeps its own words; an unread detail claims nothing.
for (const [runtime, said, differs] of [[0, true, false], [120, false, true], [null, false, false]]) {
  const page = await boot({rows: [rows[0]], cards: {'a|2013': answer('Дом', 2013, [film('1', 'Дом', 2013, runtime)])}});
  const check = () => assert.deepEqual([/В TMDB не указана длительность/.test(page.html()), /Не сходится длина|Длина расходится|≠ длина/.test(page.html())], [said, differs], String(runtime));
  check();
  await page.click('data-act', 'other');
  assert.equal(/В TMDB не указана длительность/.test(page.html()), said);
  await page.click('data-choose', '1');
  check();
}
console.log('admin-limb-garden runtime: ok');
