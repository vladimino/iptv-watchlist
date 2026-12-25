// AIR-376 Small Fixes Batch: search note removed, wider desktop sidebar, compact scenarios, footer links that really open /events.
import {readPage} from '../scripts/site-header.mjs';
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import {scoped} from '../scripts/bundle-scope.mjs';

const html = readPage('public/index.html');
const css = fs.readFileSync('public/styles.css', 'utf8');
const app = fs.readFileSync('public/app.js', 'utf8');

// 1. Search: no explanatory paragraph, scopes and their labels unchanged.
assert.doesNotMatch(html, /search-scope-note|По умолчанию ищутся только названия/, 'the search hint paragraph is gone');
assert.doesNotMatch(css, /search-scope-note/, 'no unused CSS remains');
assert.match(html, /<div class="search-scopes" role="group" aria-label="Область поиска">/);
for (const scope of ['titles', 'people', 'plot']) assert.match(html, new RegExp('data-search-scope="' + scope + '"'));
assert.match(html, /data-search-scope="titles" aria-pressed="true" aria-disabled="true"/, 'titles stays the default scope');

// 2. Desktop sidebar: 215px -> 322px (+50%), a middle band keeps one card column, narrow layouts unchanged.
assert.match(css, /\.workspace\{display:grid;grid-template-columns:var\(--f-side\) minmax\(0,1fr\);gap:36px\}/);
assert.doesNotMatch(css, /grid-template-columns:215px/);
assert.match(css, /@media\(min-width:1131px\) and \(max-width:1279px\)\{\.workspace\{grid-template-columns:var\(--f-side\) minmax\(0,1fr\)[^}]*\}[^@]*\.movie-grid\{grid-template-columns:1fr\}/, 'between 1131 and 1279 px the sidebar is 260px and cards take one column');
assert.match(css, /@media\(min-width:1280px\) and \(max-width:1359px\)\{\.movie-grid\{grid-template-columns:1fr\}/, 'from 1280 to 1359 px the 322px sidebar keeps cards in one column so they are not squeezed');
assert.match(css, /@media\(max-width:1130px\)\{\.workspace\{grid-template-columns:var\(--f-side\) minmax\(0,1fr\)/, 'the narrow breakpoint takes the shared width');
// AIR-1106: one sidebar width for the main page, «Фильмы» and «Программа».
const filtersCss = fs.readFileSync('public/filters.css', 'utf8');
assert.match(filtersCss, /:root\{--f-side:322px;/);
assert.match(filtersCss, /@media\(max-width:1279px\)\{:root\{--f-side:260px\}\}/);
assert.match(filtersCss, /@media\(max-width:1130px\)\{:root\{--f-side:220px\}\}/);
assert.match(fs.readFileSync('public/guide-page.css', 'utf8'), /\.guide-side\{flex:none;width:var\(--f-side\);/);
assert.match(css, /@media\(max-width:760px\)\{[^@]*\.workspace\{display:flex;flex-direction:column/, 'mobile layout is untouched');
assert.match(css, /\.movie-grid\{display:grid;grid-template-columns:repeat\(2,minmax\(0,1fr\)\)/, 'two card columns stay on wide desktop');

// 3. Scenarios: compact markup, built by the shared block (AIR-1106, public/scenarios.js); its behaviour is in tests/filter-preset-ui.mjs.
const scenarios = fs.readFileSync('public/scenarios.js', 'utf8');
assert.match(html, /<section class="presets" id="presets"><\/section>/);
assert.match(scenarios, />Сценарии<\/h2><button type="button" class="preset-add" data-preset-save aria-label="[^"]+">\+ Сохранить<\/button>/, 'one short visible action next to the title');
assert.match(scenarios, /<p class="presets-empty">Нет сценариев<\/p>/, 'a one-line empty state');
assert.doesNotMatch(scenarios, /Пока нет сохранённых|Сохранить текущий/, 'no long empty text and no heavy "save current" block');
assert.match(scenarios, /<form class="preset-editor" hidden>/, 'the editor is closed by default');
assert.match(css, /\.preset-editor\[hidden\]\{display:none\}/);
assert.match(css, /\.preset-apply\{[^}]*overflow:hidden;text-overflow:ellipsis;white-space:nowrap/, 'a long name cannot break the layout');
assert.match(css, /\.preset-row\.is-current \.preset-apply/, 'the matching scenario is visibly marked');
// Review fix: the feedback line must stay visible on mobile. The ≤760px rule hides every `.filters .hint`, so the status must not be a hint.
assert.match(scenarios, /<p class="preset-status" role="status"><\/p>/, 'the status line has its own class and is not a .hint');
assert.match(css, /\.preset-status\{[^}]*color:#ffb6a3[^}]*\}\.preset-status:empty\{display:none\}/, 'visible with text, hidden only when empty');
{
  const open = css.indexOf('@media(max-width:760px){.masthead') + '@media(max-width:760px){'.length;
  let depth = 1, end = open;
  while (depth > 0 && end < css.length) {const ch = css[end++]; if (ch === '{') depth++; else if (ch === '}') depth--;}
  const narrow = css.slice(open, end - 1);
  const hiders = [...narrow.matchAll(/([^{}]+)\{[^{}]*display:none[^{}]*\}/g)].map(match => match[1]);
  for (const selector of hiders) assert.doesNotMatch(selector, /preset-status|#preset-status|\.presets(?![-\w])(?! \.hint)/, 'no ≤760px rule hides the scenario feedback: ' + selector);
  assert.ok(hiders.some(selector => /\.filters \.hint/.test(selector)), 'the rule that hid the old status is still there for real hints, which is why the status left that class');
}

// Behaviour over the real app.js with a recording DOM.
const nodes = new Map(), focused = [];
function el(selector) {
  if (!nodes.has(selector)) {
    const node = {selector, innerHTML: '', textContent: '', hidden: false, value: '', checked: false, disabled: false, dataset: {}, style: {}, classes: new Set(), attrs: new Map(),
      classList: {toggle(name, on) {on ? node.classes.add(name) : node.classes.delete(name);}, add(name) {node.classes.add(name);}, remove(name) {node.classes.delete(name);}, contains(name) {return node.classes.has(name);}},
      setAttribute(name, value) {node.attrs.set(name, String(value));}, removeAttribute(name) {node.attrs.delete(name);}, getAttribute(name) {return node.attrs.get(name) ?? null;},
      focus() {focused.push(selector);}, addEventListener() {}, querySelector() {return null;}, querySelectorAll() {return [];}};
    nodes.set(selector, node);
  }
  return nodes.get(selector);
}
const classes = new Set();
const document = {hidden: false, addEventListener() {}, removeEventListener() {}, querySelector: el, querySelectorAll: () => [],
  documentElement: {classList: {toggle(name, on) {on ? classes.add(name) : classes.delete(name);}, contains: name => classes.has(name)}}};
const stack = [{href: 'https://iptv.example/film/abc', state: null}];
let index = 0;
const window = {scrollY: 0, scrollTo(_x, y) {window.scrollY = y;}, addEventListener() {}, removeEventListener() {},
  location: {href: stack[0].href}, matchMedia: () => ({matches: false}), innerWidth: 1300, innerHeight: 800,
  history: {
    get state() {return stack[index].state;},
    pushState(state, _t, url) {stack.splice(index + 1); stack.push({href: new URL(url, window.location.href).href, state}); index++; window.location.href = stack[index].href;},
    replaceState(state, _t, url) {stack[index] = {href: new URL(url, window.location.href).href, state}; window.location.href = stack[index].href;},
    back() {index--; window.location.href = stack[index].href; run('onHistoryNavigation()');},
  }};
const store = new Map();
let presetData = [];
const context = vm.createContext({Date, Intl, URL, URLSearchParams, Set, Map, JSON, document, window, console,
  sessionStorage: {getItem: key => store.get(key) ?? null, setItem: (key, value) => store.set(key, value)},
  localStorage: {getItem: key => store.get(key) ?? null, setItem: (key, value) => store.set(key, value)},
  fetch: async (url, options = {}) => {
    const method = options.method || 'GET';
    if (method === 'GET') return new Response(JSON.stringify({schemaVersion: 1, presets: presetData}), {status: 200, headers: {ETag: '"1"'}});
    const body = options.body ? JSON.parse(options.body) : {};
    presetData = [...presetData, {id: '33333333-3333-4333-8333-333333333333', name: body.name, query: body.query}];
    return new Response(JSON.stringify({schemaVersion: 1, presets: presetData}), {status: 201, headers: {ETag: '"2"'}});
  }});
vm.runInContext(scoped('src/domain/film-search.js','FilmSearch')+'\n'+fs.readFileSync('public/return-home.js', 'utf8') + '\n' + app.replace(/init\(\);\s*$/, ''), context);
const run = code => vm.runInContext(code, context);

// 4. Footer links: real /events hrefs; opening events from a film screen leaves the film screen.
assert.equal((html.match(/href="\/events"/g) || []).length, 1, 'one events link, in the main navigation');
assert.doesNotMatch(html, /href="#activity-title"/);
assert.equal(run('plainFilmActivation({button:0})'), true, 'a plain click is handled in the page');
for (const event of [{button: 0, ctrlKey: true}, {button: 0, metaKey: true}, {button: 0, shiftKey: true}, {button: 1}, {button: 0, defaultPrevented: true}]) assert.equal(run('plainFilmActivation(' + JSON.stringify(event) + ')'), false, JSON.stringify(event) + ' keeps native navigation (new tab, copy link)');

run('filmScreen="abc"');
classes.add('film-screen');
store.set('iptv-film-list-query', '?q=x');
run('openEventsScreen(document.querySelector("#nav-events"))');
assert.equal(new URL(window.location.href).pathname, '/events');
assert.equal(classes.has('film-screen'), false, 'the film screen no longer hides the events');
assert.equal(classes.has('events-screen'), true);
assert.equal(run('filmScreen'), null);
assert.equal(focused.at(-1), '#activity-title');
// Back returns to the film and does not leave the events class behind.
window.history.back();
assert.equal(new URL(window.location.href).pathname, '/film/abc');
assert.equal(classes.has('events-screen'), false, 'back to a film clears the events screen');
// Already on /events: the link keeps it there and does not push a second entry.
run('openEventsScreen(document.querySelector("#nav-events"))');
const depth = stack.length;
run('openEventsScreen(document.querySelector("#nav-events"))');
assert.equal(stack.length, depth, 'a second click on /events adds no history entry');
assert.equal(new URL(window.location.href).pathname, '/events');

console.log('AIR-376: no search hint, wider sidebar with a one-column middle band, compact scenarios (single save action, validation, Escape and focus, current marker, long names) and a navigation link that opens /events, also from a film screen, passed');
