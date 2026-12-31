// AIR-1318 / ADR 0333: «Программа» after a choose whose reply is lost or refused. No dead «Отменить»: an unknown outcome offers «Повторить» with the same request id, a superseded press offers nothing.
import assert from 'node:assert/strict';
import fs from 'node:fs';

const source = fs.readFileSync('public/guide-page.js', 'utf8');
const slice = (from, to) => source.slice(source.indexOf(from), source.indexOf(to));
const page = new Function('fetch', 'crypto', `
  const CORRECTION_URL = '/api/airing-correction';
  let correction = null, channel = 'c1', rereads = 0, indexPromise = null;
  const paint = () => {}, readCards = () => {}, readIndex = async () => { rereads++; return false; };
  const madrid = () => '20:25', escape = value => String(value), block = (key, html) => html;
  ${slice('async function postCorrection', 'async function detach')}
  ${slice('async function undo(press)', '// The catalogue title search')}
  ${slice('  const REFUSED', '  function pickResults')}
  ${slice('  function correctionBlock', '  const block = ')}
  return {
    open: () => (correction = {show: {channelId: 'c1', start: 0, filmId: 'film:a'}, title: 'Heat', state: 'picking', press: 7}),
    choose, unchoose, undo, html: () => correctionBlock(), rereads: () => rereads, correction: () => correction
  };
`);

const sent = [];
let replies = [];
const fetch = async (url, init) => {
  sent.push(JSON.parse(init.body));
  const next = replies.shift();
  if (next === 'lost') throw new TypeError('network');
  return {ok: next.status === 200, json: async () => next.body};
};
let ids = 0;
const view = page(fetch, {randomUUID: () => 'request-' + ++ids});
const refusal = code => ({status: 409, body: {code}});
const actions = () => [...view.html().matchAll(/<button[^>]*(data-guide-[a-z]+)>([^<]+)</g)].map(match => match[1] + ' ' + match[2]);

// The reply is lost: only «Повторить», which sends the same request id and learns that the choice is in.
let press = view.open();
replies = ['lost', {status: 200, body: {press: 8}}];
await view.choose(press, {filmId: 'film:b'}, 'Heat (2020)');
assert.equal(press.state, 'choose_unknown');
assert.match(view.html(), /выбран ли фильм «Heat \(2020\)» для показа/);
assert.deepEqual(actions(), ['data-guide-rechoose Повторить']);
assert.equal(view.rereads(), 1, 'the programme is read again');
await view.choose(press, {filmId: 'film:b'}, 'Heat (2020)');
assert.equal(sent[1].requestId, sent[0].requestId);
assert.equal(press.state, 'chosen');
assert.deepEqual(actions(), ['data-guide-unchoose Отменить']);

// A server failure leaves the outcome unknown too.
press = view.open();
replies = [{status: 503, body: {code: 'unavailable'}}];
await view.choose(press, {filmId: 'film:b'}, 'Heat (2020)');
assert.deepEqual(actions(), ['data-guide-rechoose Повторить']);

// A refusal that wrote nothing keeps the detach undoable.
press = view.open();
replies = [refusal('film_not_offered')];
await view.choose(press, {filmId: 'film:b'}, 'Heat (2020)');
assert.equal(press.state, 'picking');
assert.deepEqual(actions(), ['data-guide-undo Отменить']);

// A superseded press, on the choice or on either undo, offers no action.
for (const act of ['choose', 'undo', 'unchoose']) {
  press = view.open();
  if (act === 'undo') press.state = 'done';
  if (act === 'unchoose') {press.state = 'chosen'; press.choice = {title: 'Heat', press: 8};}
  replies = [refusal('press_superseded')];
  await (act === 'choose' ? view.choose(press, {filmId: 'film:b'}, 'Heat') : view[act](press));
  assert.equal(press.state, 'stale', act);
  assert.deepEqual(actions(), [], act);
}

// A TMDB movie: the repeat of a lost reply sends the same movie and request id.
sent.length = 0;
press = view.open();
replies = ['lost', {status: 200, body: {press: 8}}];
await view.choose(press, {tmdbId: '901'}, 'Fever (1999)');
await view.choose(press, press.choice.named, press.choice.title);
assert.deepEqual([sent[1].tmdbId, sent[1].requestId, sent[1].filmId], ['901', sent[0].requestId, undefined]);
assert.equal(press.state, 'chosen');

// A refusal of the admission says why and leaves the detach undoable.
press = view.open();
replies = [refusal('policy_excluded')];
await view.choose(press, {tmdbId: '99'}, 'Doc');
assert.equal(press.state, 'picking');
assert.equal(press.error, 'Документальные фильмы и концерты не добавляются.');

// The added Film stayed for a passing cause: the same undo is offered again; for a lasting one only the reason is said.
sent.length = 0;
press = view.open();
press.state = 'chosen'; press.choice = {title: 'Fever', press: 8};
replies = [{status: 200, body: {press: 9, film: {removed: false, reason: 'lease_held'}}}, {status: 200, body: {press: 9, film: {removed: true}}}];
await view.unchoose(press);
assert.match(view.html(), /Фильм остался в каталоге: идёт поиск фильмов/);
assert.deepEqual(actions(), ['data-guide-pick Выбрать фильм', 'data-guide-undo Отменить', 'data-guide-unadd Убрать фильм из каталога']);
press.choice = press.kept.retry;
await view.unchoose(press);
assert.equal(sent[1].requestId, sent[0].requestId);
assert.doesNotMatch(view.html(), /остался в каталоге/);
press.state = 'chosen'; press.choice = {title: 'Fever', press: 8};
replies = [{status: 200, body: {press: 9, film: {removed: false, reason: 'refused', reasons: ['rating']}}}];
await view.unchoose(press);
assert.match(view.html(), /уже используется/);
assert.deepEqual(actions(), ['data-guide-pick Выбрать фильм', 'data-guide-undo Отменить']);

// A removal that could not check the Film is offered again; a merged or absent one is only said.
press.state = 'chosen'; press.choice = {title: 'Fever', press: 8};
replies = [{status: 200, body: {press: 9, film: {removed: false, reason: 'refused', reasons: ['unreadable']}}}];
await view.unchoose(press);
assert.match(view.html(), /не удалось проверить/);
assert.ok(actions().includes('data-guide-unadd Убрать фильм из каталога'));
press.state = 'chosen'; press.choice = {title: 'Fever', press: 8};
replies = [{status: 200, body: {press: 9, film: {removed: false, reason: 'merged'}}}];
await view.unchoose(press);
assert.match(view.html(), /Фильм не убран: его объединили с другим фильмом/);
assert.deepEqual(actions(), ['data-guide-pick Выбрать фильм', 'data-guide-undo Отменить']);

console.log('airing correction page: lost and refused presses leave no dead action');
