// Admin canonical Film card: the facts of the typed Film read of Main `/film/film:<id>` (scores, people, shows; AIR-649).
// Owner visual of Four Brothers: identity-only stub (title, original, aliases, film:20o6, letterboxd+tmdb claims,
// not_in_snapshot so title/metadata actions stay hidden). The read paints its sections; it does not invent a programme record,
// an unproved fact is never «нет», and a failed read offers «Попробуй ещё раз».
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const client = fs.readFileSync('src/admin/client.js', 'utf8');
assert.doesNotMatch(client, /ADMIN_CANONICAL_CONSUMER_ENABLED/);
const page = fs.readFileSync('public/return-home.js', 'utf8') + '\n' + fs.readFileSync('public/admin.js', 'utf8').replace(/\nstartAdmin\(\);\s*$/, '\n');
const context = vm.createContext({
  window: {location: {href: 'https://admin.test/admin?search=canonical'}, addEventListener() {}, matchMedia: null},
  document: {documentElement: {classList: {toggle() {}}}, querySelector: () => null, querySelectorAll: () => [], addEventListener() {}},
  URL, URLSearchParams, Promise, JSON, Object, Array, Number, String, Map, Set, Intl, Date, console,
});
vm.runInContext(client + '\n' + page, context);
const call = (name, ...args) => vm.runInContext(name, context)(...args);

const sections = {
  credits: {state: 'resolved', authority: 'canonical', people: [{role: 'director', name: {value: 'Джон Синглтон'}}, {role: 'actor', originalName: 'Марк Уолберг'}], roles: {director: {unnamed: 0, truncated: false}, actor: {unnamed: 0, truncated: false}}},
  availability: {state: 'present', shows: [], reason: 'no_known_shows'},
  personal: {state: 'present', watched: {state: 'present', value: true}, rating: {state: 'present', value: 3.5}, coverage: {state: 'complete'}},
  predictions: {state: 'present', prediction: {predictedRating: 4.6, probability4Plus: 0.8}, freshness: {state: 'current'}},
};
const identity = {
  verdict: 'found',
  filmId: 'film:20o6',
  display: {state: 'resolved', title: {value: 'Кровь за кровь'}},
  sections: {metadata: {state: 'resolved', originalTitle: 'Four Brothers'}},
  aliases: [{kind: 'alias', value: 'Four Brothers'}],
  claims: [{scheme: 'letterboxd', value: '20o6'}, {scheme: 'tmdb', value: '8292'}],
  review: {state: 'not_in_snapshot'},
};
const card = (changed = {}) => call('adminCanonicalPanel', {...identity, filmRead: {state: 'found', filmId: 'film:20o6', sections: {...sections, ...changed}}});
const RETRY = /data-admin-film-read-retry>Попробуй ещё раз</;

const hydrated = card();
assert.match(hydrated, /Кровь за кровь/, 'the canonical title stays the heading');
assert.match(hydrated, /Four Brothers/);
assert.doesNotMatch(hydrated.replace(/data-[\w-]+="[^"]*"/g, ''), /20o6|8292|letterboxd|tmdb|Letterboxd/i, 'the card shows no id and no technical source name');
assert.match(hydrated, /твоя оценка<\/dt><dd>3\.5 · просмотрен</);
assert.match(hydrated, /прогноз<\/dt><dd>4\.6 · 80%</);
assert.match(hydrated, /Режиссёр<\/dt><dd>Джон Синглтон/);
assert.match(hydrated, /В ролях<\/dt><dd>Марк Уолберг/);
assert.match(hydrated, /Нет показов в текущем окне программы/);
assert.match(hydrated, /нет в текущей программе/, 'owner title/metadata actions stay unavailable outside the programme');
assert.doesNotMatch(hydrated, RETRY);

const shown = card({availability: {state: 'partial', reason: 'shows_limit', shows: [{channel: 'Кино ТВ', start: Date.parse('2026-12-20T18:00:00.000Z')}]}});
assert.match(shown, /Кино ТВ/);
assert.match(shown, /Мадрид/);
assert.match(shown, /Показана только часть показов/);

// Proven absence is «нет»; an unknown is not.
const absent = card({personal: {state: 'present', watched: {state: 'unknown'}, rating: {state: 'absent'}, coverage: {state: 'complete'}}, predictions: {state: 'absent', prediction: null}});
assert.match(absent, /твоя оценка<\/dt><dd>нет</);
assert.match(absent, /прогноз<\/dt><dd>нет</);
const unknown = card({
  personal: {state: 'partial', watched: {state: 'unknown'}, rating: {state: 'unknown'}, coverage: {state: 'partial'}},
  predictions: {state: 'unknown', prediction: null, reason: 'no_stored_prediction'},
  availability: {state: 'unknown', reason: 'no_verified_alias', shows: []},
  credits: {state: 'resolved', people: [], roles: {}},
});
assert.match(unknown, /твоя оценка<\/dt><dd>неизвестно/);
assert.match(unknown, /прогноз<\/dt><dd>неизвестно</);
assert.match(unknown, /Показы неизвестны/);
assert.match(unknown, /Режиссёр<\/dt><dd>неизвестно/);
assert.doesNotMatch(unknown, />нет<|Нет показов|не указаны|no_verified_alias|no_stored_prediction/);
assert.match(card({predictions: {...sections.predictions, freshness: {state: 'stale', reason: 'recovery_requested'}}}), /4\.6 · 80% · ожидает пересчёта</);

// A section that could not be read says so and offers a retry; the others stay.
const broken = card({predictions: {state: 'unavailable', prediction: null, reason: 'prediction_secret'}, credits: {state: 'unavailable', reason: 'credits_secret'}});
assert.match(broken, /прогноз<\/dt><dd>не удалось прочитать</);
assert.match(broken, /Сведения о людях недоступны/);
assert.match(broken, /3\.5 · просмотрен/);
assert.match(broken, RETRY);
assert.doesNotMatch(broken, /_secret/);

for (const state of ['unavailable', 'error', 'conflict']) {
  const failed = call('adminCanonicalPanel', {...identity, filmRead: {state, filmId: 'film:20o6'}});
  assert.match(failed, /Кровь за кровь/);
  assert.match(failed, /Это не значит, что их нет/);
  assert.match(failed, RETRY);
  assert.doesNotMatch(failed, /3\.5|4\.6|Джон Синглтон|твоя оценка|Нет показов|нет в прогнозе/);
  assert.match(failed, /нет в текущей программе/);
}

// The retry reads the same typed Film read and repaints only its own block.
const asked = [];
let answer = new Response('{}', {status: 503});
context.fetch = async url => { asked.push(url); return answer; };
const block = {innerHTML: '', getAttribute: () => 'film:20o6', focus() {}};
const button = {disabled: false, closest: selector => (selector === '[data-admin-film-read]' ? block : null)};
const press = () => call('onAdminDetailClick', {preventDefault() {}, target: {closest: selector => (selector === '[data-admin-film-read-retry]' ? button : null)}});
await press();
assert.match(block.innerHTML, RETRY);
answer = new Response(JSON.stringify({contract: 'film-detail/1', verdict: 'found', filmId: 'film:20o6', sections}), {status: 200});
await press();
assert.match(block.innerHTML, /3\.5 · просмотрен/);
assert.deepEqual(asked, Array(2).fill('/api/catalog/film-id/film%3A20o6?sections=watchlist,availability,personal,predictions'));
console.log('admin-canonical-overlay: ok');
