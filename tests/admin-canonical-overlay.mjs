// Admin canonical Film card: poster, titles, year, TMDB link, director and cast from the Admin Film read.
// No score, forecast or showing; a fact that was not read is not invented.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const client = fs.readFileSync('src/admin/client.js', 'utf8');
assert.doesNotMatch(client, /ADMIN_CANONICAL_CONSUMER_ENABLED/);
// The Letterboxd rule as build.mjs takes it from the public script.
const app = fs.readFileSync('public/app.js', 'utf8');
const rule = app.slice(app.indexOf('const LETTERBOXD_FILM_URL='), app.indexOf('function letterboxdHref('));
const page = rule + '\n' + fs.readFileSync('public/return-home.js', 'utf8') + '\n' + fs.readFileSync('public/admin.js', 'utf8').replace(/\nstartAdmin\(\);\s*$/, '\n');
const context = vm.createContext({
  window: {location: {href: 'https://admin.test/admin?search=canonical'}, addEventListener() {}, matchMedia: null},
  document: {documentElement: {classList: {toggle() {}}}, querySelector: () => null, querySelectorAll: () => [], addEventListener() {}},
  URL, URLSearchParams, Promise, JSON, Object, Array, Number, String, Map, Set, Intl, Date, console,
});
vm.runInContext(client + '\n' + page, context);
const call = (name, ...args) => vm.runInContext(name, context)(...args);

const credits = {state: 'resolved', authority: 'canonical', people: [{role: 'director', name: {value: 'Джон Синглтон'}}, ...Array.from({length: 8}, (_, i) => ({role: 'actor', originalName: 'Actor ' + (i + 1)}))]};
const identity = {
  verdict: 'found',
  filmId: 'film:20o6',
  display: {state: 'resolved', title: {value: 'Кровь за кровь'}},
  sections: {metadata: {state: 'resolved', originalTitle: 'Four Brothers', year: 2005, poster: 'https://image.tmdb.org/t/p/w500/x.jpg', otherTitles: ['Четыре брата']}, credits},
  aliases: [{kind: 'title', value: 'Programme spelling'}],
  claims: [{scheme: 'letterboxd', value: '20o6'}, {scheme: 'tmdb', value: '8292'}],
  review: {state: 'not_in_snapshot'},
};
const card = (changed = {}, form = '') => call('adminCanonicalPanel', {...identity, ...changed}, form);

const shown = card();
assert.match(shown, /<h2 id="admin-detail-title" tabindex="-1">Кровь за кровь<\/h2><p class="pc-original" data-film-original>Four Brothers<\/p>/);
assert.match(shown, /2005<span aria-hidden="true">·<\/span><a href="https:\/\/www\.themoviedb\.org\/movie\/8292"/);
assert.match(shown, /movie\/8292"[^>]*>TMDB ↗<\/a><span aria-hidden="true">·<\/span><a href="https:\/\/boxd\.it\/20o6" target="_blank" rel="noopener noreferrer">Letterboxd ↗<\/a>/);
const lbHref = changed => /href="([^"]*(?:letterboxd\.com|boxd\.it)[^"]*)"/.exec(card(changed))?.[1];
const stored = url => ({sections: {metadata: {...identity.sections.metadata, url}, credits}});
assert.equal(lbHref(stored('https://letterboxd.com/film/four-brothers/')), 'https://letterboxd.com/film/four-brothers/', 'the stored film page wins');
assert.equal(lbHref(stored('https://www.themoviedb.org/movie/8292')), 'https://boxd.it/20o6', 'a TMDB page is not Letterboxd');
assert.equal(lbHref({claims: [{scheme: 'tmdb', value: '8292'}]}), 'https://letterboxd.com/tmdb/8292');
assert.equal(lbHref({claims: []}), undefined, 'nothing proven is no link');
assert.equal(lbHref({claims: [{scheme: 'tmdb', value: '1'}, {scheme: 'tmdb', value: '2'}]}), undefined);
assert.match(shown, /<img src="https:\/\/image\.tmdb\.org\/t\/p\/w500\/x\.jpg"/);
assert.match(shown, /Другие названия: <span>Четыре брата<\/span>/);
assert.match(shown, /Режиссёр<\/dt><dd>Джон Синглтон</);
assert.match(card({sections: {metadata: identity.sections.metadata, credits: {state: 'resolved', people: [{role: 'director', name: 'Джон', personId: 'person:director/j s'}]}}}), /<dd><a href="\/person\/person%3Adirector%2Fj%20s">Джон<\/a><\/dd>/, 'a canonical Person id makes a link');
assert.match(shown, /В ролях<\/dt><dd>Actor 1, [^<]*Actor 6 и ещё 2</);
assert.match(shown, /Здесь название изменить нельзя/);
assert.doesNotMatch(shown, /Показ|оценк|прогноз|Programme spelling|<button|<input/i);
assert.ok(card({}, '<form data-x></form>').indexOf('data-x') < card({}, '<form data-x></form>').indexOf('В ролях'), 'the title form is above the credits');
assert.match(card({review: {state: 'unavailable'}}), /data-admin-review-unavailable/);
assert.doesNotMatch(card({claims: [{scheme: 'tmdb', value: '1'}, {scheme: 'tmdb', value: '2'}]}), /themoviedb/, 'two keys are no link');
assert.match(card({sections: {metadata: identity.sections.metadata, credits: {state: 'unavailable', reason: 'credits_secret'}}}), /Режиссёр и актёры не прочитаны/);
const bare = card({display: {state: 'title_missing'}, sections: {metadata: {originalTitle: 'Four Brothers'}}});
assert.match(bare, />Four Brothers<\/h2><p class="pc-original" data-film-original hidden>/);
assert.doesNotMatch(bare, /<img|pc-credits/);
console.log('admin-canonical-overlay: ok');
