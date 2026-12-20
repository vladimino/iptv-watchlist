// Admin canonical Film card: the same catalog overlay as Main `/film/film:<id>` (scores, people, shows).
// Owner visual of Four Brothers: identity-only stub (title, original, aliases, film:20o6, letterboxd+tmdb claims,
// not_in_snapshot so title/metadata actions stay hidden). Overlay paints the catalog row; it does not invent a programme record.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const client = fs.readFileSync('src/admin/client.js', 'utf8');
assert.match(client, /const ADMIN_CANONICAL_CONSUMER_ENABLED=true;/);
const page = fs.readFileSync('public/return-home.js', 'utf8') + '\n' + fs.readFileSync('public/admin.js', 'utf8').replace(/\nstartAdmin\(\);\s*$/, '\n');
const context = vm.createContext({
  window: {location: {href: 'https://admin.test/admin?search=canonical'}, addEventListener() {}, matchMedia: null},
  document: {documentElement: {classList: {toggle() {}}}, querySelector: () => null, querySelectorAll: () => [], addEventListener() {}},
  URL, URLSearchParams, Promise, JSON, Object, Array, Number, String, Map, Set, Intl, Date, console,
});
vm.runInContext(client + '\n' + page, context);
const call = (name, ...args) => vm.runInContext(name, context)(...args);

const overlayFilm = {
  tmdbId: '8292',
  canonicalIdentity: 'tmdb:8292',
  actualRating: 3.5,
  watched: true,
  prediction: {predictedRating: 4.6, probability4Plus: 0.8},
  directors: [{id: 'person:d', name: 'Джон Синглтон'}],
  actors: [{id: 'person:a', name: 'Марк Уолберг'}],
  shows: [],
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

const stub = call('adminCanonicalPanel', identity);
assert.match(stub, /Кровь за кровь/);
assert.match(stub, /Four Brothers/);
assert.match(stub, /film:20o6/);
assert.match(stub, /letterboxd:20o6/);
assert.match(stub, /tmdb:8292/);
assert.match(stub, /нет в опубликованной программе/);
assert.match(stub, /Оценка и прогноз для этой страницы не собраны/);
assert.match(stub, /Сведения о людях недоступны/);
assert.match(stub, /Показы для этой страницы не собраны/);
assert.doesNotMatch(stub, /4\.6/);
assert.doesNotMatch(stub, /Джон Синглтон/);

const hydrated = call('adminCanonicalPanel', {...identity, catalogOverlay: {state: 'found', film: overlayFilm}});
assert.match(hydrated, /Кровь за кровь/, 'the canonical title stays the heading');
assert.match(hydrated, /data-admin-catalog-overlay="found"/);
assert.match(hydrated, /оценка Letterboxd<\/dt><dd>3\.5 · просмотрен/);
assert.match(hydrated, /прогноз<\/dt><dd>4\.6 · 80%/);
assert.match(hydrated, /Режиссёр<\/dt><dd>Джон Синглтон/);
assert.match(hydrated, /В ролях<\/dt><dd>Марк Уолберг/);
assert.match(hydrated, /Нет показов в текущем окне программы/);
assert.match(hydrated, /нет в опубликованной программе/, 'owner title/metadata actions stay unavailable outside the programme');
assert.doesNotMatch(hydrated, /Оценка и прогноз для этой страницы не собраны/);
assert.doesNotMatch(hydrated, /Сведения о людях недоступны/);
assert.doesNotMatch(hydrated, /Показы для этой страницы не собраны/);

const shown = call('adminCanonicalPanel', {
  ...identity,
  catalogOverlay: {state: 'found', film: {...overlayFilm, shows: [{channel: 'Кино ТВ', start: '2026-12-20T18:00:00.000Z'}]}},
});
assert.match(shown, /Кино ТВ/);
assert.match(shown, /Мадрид/);
assert.doesNotMatch(shown, /Нет показов в текущем окне программы/);

const failed = call('adminCanonicalPanel', {...identity, catalogOverlay: {state: 'unavailable'}});
assert.match(failed, /Кровь за кровь/);
assert.match(failed, /data-admin-catalog-overlay="unavailable"/);
assert.match(failed, /Оценка и прогноз для этой страницы не собраны/);
assert.match(failed, /нет в опубликованной программе/);

assert.equal(call('adminCatalogOverlayTmdb', identity), '8292', 'Four Brothers hydrates through tmdb:8292');
assert.equal(call('adminCatalogOverlayView', '8292', {ok: true, status: 200, body: {status: 'found', film: overlayFilm}}).state, 'found');
assert.equal(call('adminCatalogOverlayView', '8292', {ok: false, status: 503, body: {status: 'unavailable'}}).state, 'unavailable');
console.log('admin-canonical-overlay: ok');
