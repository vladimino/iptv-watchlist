// The owner page /admin/limb, on the code the Worker actually serves. Its page script is an asset of the built Worker (the file build.mjs makes, run after
// `return-home.js` as the page loads it) and runs in a vm over a generic DOM stand-in: it starts only its own script, sends exactly one initial GET to its own route
// and throws nothing. It also reads the nav of every owner page. The retired queue, revoke and identity pages are not served.
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {pathToFileURL} from 'node:url';
import path from 'node:path';
import {workerBundle} from './worker-bundle.mjs';

const WB=workerBundle();
const bundleText = fs.readFileSync(WB.index, 'utf8');
const start = bundleText.indexOf('const ASSETS=') + 'const ASSETS='.length;
const end = bundleText.indexOf(';\nconst FILM_TITLE_DICTIONARY');
assert.ok(start >= 'const ASSETS='.length && end > start, 'the served assets are in the built Worker');
const ASSETS = JSON.parse(bundleText.slice(start, end));
const returnHome = ASSETS['/return-home.js'].body;
const PAGES = {
  limb: {route: '/admin/limb', script: '/admin-limb.js', own: 'limb', ownPath: /^\/api\/admin\/limb\/stuck/},
};

// ---- the served pages: routes, nav, no identity queue on the Limb page ----
const NAV = [['/admin', 'Панель управления'], ['/admin/films', 'Фильмы'], ['/admin/people', 'Люди'], ['/admin/collections', 'Списки'], ['/admin/letterboxd', 'Архив Letterboxd'], ['/admin/limb', 'Лимб'], ['/admin/channels', 'Каналы'], ['/admin/settings', 'Настройки']];
for (const route of ['/admin', '/admin/films', '/admin/letterboxd', '/admin/limb', '/admin/channels']) {
  const asset = ASSETS[route];
  assert.ok(asset, route + ' is a served page');
  const nav = asset.body.match(/<nav class="admin-views"[^>]*>[\s\S]*?<\/nav>/);
  assert.ok(nav, route + ' has the sections nav');
  const links = [...nav[0].matchAll(/<a\b([^>]*)>([^<]*)<\/a>/g)].map(match => [match[1].match(/href="([^"]+)"/)[1], match[2]]);
  assert.deepEqual(links, NAV, route + ': the same tabs in the same order');
  const current = [...nav[0].matchAll(/<a\b([^>]*aria-current="page"[^>]*)>([^<]*)<\/a>/g)].map(match => match[1].match(/href="([^"]+)"/)[1]);
  assert.deepEqual(current, [route], route + ': exactly its own tab is current');
}
for (const gone of ['/admin/limb/all', '/admin-limbo.js', '/admin/identity', '/admin-identity.js', '/admin/identity/revoke', '/admin-identity-revoke.js']) assert.equal(ASSETS[gone], undefined, gone + ' is not served');

// ---- the built Worker serves the page; the retired addresses lead to it ----
{
  const worker = (await import(pathToFileURL(WB.index).href + '?startup=' + process.pid)).default;
  for (const [route, key] of [['/admin/limb', '/admin/limb']]) {
    for (const method of ['GET', 'HEAD']) {
      const response = await worker.fetch(new Request('https://iptv.example' + route, {method}), {BUCKET: {}}, {waitUntil() {}});
      assert.equal(response.status, 200, method + ' ' + route);
      assert.match(response.headers.get('Content-Type'), /^text\/html/);
      assert.equal(await response.text(), method === 'HEAD' ? '' : ASSETS[key].body);
    }
  }
  for (const gone of ['/admin/limbo', '/admin/limb/all', '/admin/identity/revoke']) {
    for (const method of ['GET', 'HEAD']) {
      const response = await worker.fetch(new Request('https://iptv.example' + gone + '?cause=stalled', {method}), {BUCKET: {}}, {waitUntil() {}});
      assert.deepEqual([response.status, response.headers.get('Location')], [302, '/admin/limb?cause=stalled'], method + ' ' + gone);
    }
  }
}

// A generic element: every property can be set and read back, every method is a no-op that returns an element.
function node(name, registry) {
  const store = new Map([['hidden', false], ['value', ''], ['checked', false], ['disabled', false], ['textContent', ''], ['innerHTML', ''], ['dataset', {}], ['open', false], ['selector', name]]);
  const proxy = new Proxy(function () {}, {
    get(_target, key) {
      if (key === Symbol.toPrimitive) return () => '';
      if (store.has(key)) return store.get(key);
      if (key === 'addEventListener') return (type, fn) => registry.listeners.push({name, type, fn});
      if (key === 'classList') return {add() {}, remove() {}, toggle() {}, contains: () => false};
      if (key === 'style') return {};
      if (key === 'querySelectorAll') return () => [];
      if (key === 'closest' || key === 'matches' || key === 'getAttribute') return () => null;
      if (key === 'children' || key === 'childNodes') return [];
      if (typeof key === 'symbol') return undefined;
      return () => proxy;
    },
    set(_target, key, value) {store.set(key, value); return true;},
    apply() {return proxy;},
  });
  return proxy;
}

const LIMB_BODY = {rows: [], next: null, hold: null};

async function boot(page, {fail = false, hold = false} = {}) {
  const spec = PAGES[page], registry = {listeners: []}, nodes = new Map();
  const get = selector => {if (!nodes.has(selector)) nodes.set(selector, node(selector, registry)); return nodes.get(selector);};
  const sent = [], errors = [], rejections = [];
  let release = null;
  const gate = hold ? new Promise(resolve => {release = resolve;}) : null;
  const fetchImpl = async input => {
    const path = String(input);
    const name = path.startsWith('/api/admin/limb/') ? 'limb' : 'other';
    sent.push({name, path});
    if (name === 'other') throw new Error('unexpected request ' + path);
    if (gate) await gate;
    return fail ? {ok: false, status: 503, json: async () => ({error: 'storage_unavailable'})} : {ok: true, status: 200, json: async () => LIMB_BODY};
  };
  const location = {href: 'http://127.0.0.1' + spec.route, search: '', pathname: spec.route, origin: 'http://127.0.0.1'};
  const windowObject = {addEventListener(type, fn) {registry.listeners.push({name: 'window', type, fn});}, location, history: {pushState() {}, replaceState() {}, back() {}}};
  const documentObject = {body: node('body', registry), activeElement: null, querySelector: get, querySelectorAll: () => [], addEventListener(type, fn) {registry.listeners.push({name: 'document', type, fn});}, createElement: () => node('created', registry), getElementById: id => get('#' + id)};
  const context = vm.createContext({URL, URLSearchParams, document: documentObject, window: windowObject, history: windowObject.history, location, fetch: fetchImpl, Array, Object, String, Number, Boolean, Math, JSON, Map, Set, Error, Promise, Date, Intl, RegExp, setTimeout, clearTimeout, AbortController, encodeURIComponent, decodeURIComponent, console: {log() {}, warn() {}, error: (...args) => errors.push(args.map(String).join(' '))}});
  const onRejection = reason => rejections.push(String(reason && reason.stack || reason));
  process.on('unhandledRejection', onRejection);
  let thrown = null;
  try {vm.runInContext(returnHome, context); vm.runInContext(ASSETS[spec.script].body, context);} catch (error) {thrown = error;}
  const settle = () => new Promise(resolve => setTimeout(resolve, 5));
  await settle();
  return {spec, registry, sent, errors, rejections, thrown, settle, release: () => release && release(), get, done: () => process.off('unhandledRejection', onRejection)};
}
const wired = (p, name, type) => p.registry.listeners.some(item => item.name === name && item.type === type);
const own = p => p.sent.filter(item => item.name === p.spec.own);
const foreign = p => p.sent.filter(item => item.name !== p.spec.own);

for (const page of ['limb']) {
  // 1. A normal start: nothing thrown, one initial GET to the page's own route, none to the other's, controls wired.
  {
    const p = await boot(page);
    assert.equal(p.thrown, null, page + ': the page script runs to its end without an uncaught error: ' + (p.thrown && p.thrown.message));
    assert.deepEqual(p.rejections, [], page + ': no rejected promise');
    assert.deepEqual(p.errors, [], page + ': nothing logged as an error');
    assert.equal(own(p).length, 1, page + ': exactly one initial GET to its own route');
    assert.match(own(p)[0].path, p.spec.ownPath);
    assert.deepEqual(foreign(p), [], page + ': no request at all to the other page\'s route');
    assert.ok(wired(p, '#garden', 'click'), 'the Limb buttons are wired');
    await p.settle();
    assert.equal(own(p).length, 1, page + ': still one GET after settling (no automatic repeat)');
    assert.deepEqual(foreign(p), []);
    p.done();
  }
  // 2. The first read still in flight: still one GET, nothing else started.
  {
    const p = await boot(page, {hold: true});
    assert.equal(p.thrown, null);
    assert.equal(own(p).length, 1); assert.deepEqual(foreign(p), []);
    p.release(); await p.settle(); await p.settle();
    assert.equal(own(p).length, 1); assert.deepEqual(foreign(p), []); assert.deepEqual(p.rejections, []);
    p.done();
  }
  // 3. A failed first read (503 body) is shown, handled, and not retried by itself.
  {
    const p = await boot(page, {fail: true});
    assert.equal(p.thrown, null, page + ': startup does not throw on a failing read');
    assert.deepEqual(p.rejections, [], page + ': a failed read is handled, not an unhandled rejection');
    assert.equal(own(p).length, 1, page + ': a failed read is not repeated by itself');
    assert.deepEqual(foreign(p), []);
    p.done();
  }
}
console.log('admin-limb-startup: the Limb page starts only its own read, sends one GET and throws nothing; the identity queue page is gone; the same tabs on every owner page');
