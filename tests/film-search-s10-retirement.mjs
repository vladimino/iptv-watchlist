// AIR-940 (ADR 0243 S10): inventory that the leftover search/status dual paths are gone.
// Zero hits: private Latin NFD folds in Main and Admin, consumer constants, Admin `?search=canonical` dual path,
// document-based HTML status. Retained on purpose: Finds `findsTitleKey`, queue-scoped `AdminQuery.filmQueueMatches`,
// programme browsing. The EPG owner map
// `memberTmdbOwners` and its cache are retired (AIR-858, ADR 0248 decision 14) and must not return.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const read = file => fs.readFileSync(file, 'utf8');
const walk = (dir, files = []) => {
  for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, files);
    else if (/\.(m?js|html)$/.test(entry.name)) files.push(full.replaceAll('\\', '/'));
  }
  return files;
};

const catalogSearch = read('public/catalog-search.js');
assert.doesNotMatch(catalogSearch, /\bconst CONSUMER\b/, 'CatalogSearch has no consumer constant');
assert.doesNotMatch(read('public/app.js'), /CatalogSearch\.CONSUMER/, 'app.js does not gate on a consumer constant');

const adminClient = read('src/admin/client.js');
assert.doesNotMatch(adminClient, /ADMIN_CANONICAL_CONSUMER_ENABLED/, 'the Admin consumer constant is retired');
assert.match(adminClient, /adminCall\(ADMIN_CANONICAL_SEARCH,adminCanonicalParams\(state\),plain\)/, 'the Film section always reads the canonical search');

const adminPage = read('public/admin.js');
assert.doesNotMatch(adminPage, /params\.set\(['"]search['"]/, 'the page no longer writes search=canonical');
assert.doesNotMatch(adminPage, /searchParams\.get\('search'\)/, 'a leftover search=canonical bookmark is ignored');

assert.match(read('public/app.js'), /^function normalizeSearch\(value\)\{return FilmSearch\.normalizeFilmSearchText\(value\);\}$/m);
assert.doesNotMatch(read('public/app.js'), /\.normalize\('NFD'\)/);
assert.match(read('src/domain/admin-query.js'), /^import \{normalizeFilmSearchText as fold\} from '\.\/film-search\.js';$/m);
assert.doesNotMatch(read('src/domain/admin-query.js'), /\.normalize\('NFD'\)/);

const worker = read('src/worker.js');
const status = worker.match(/async function filmDocumentStatus\(env,id\)\{[\s\S]*?\n\}/)[0];
assert.doesNotMatch(status, /memberTmdbOwners|isMember|catalogFilmIdentity/, 'HTML status does not read a published document');
assert.match(status, /FilmDetailRoute\.filmPageVerdict/, 'HTML status is the identity verdict');
assert.match(status, /return \{status:200\}/, 'a missing FilmDetailRoute fails closed as HTML 200');
assert.match(worker, /^const findsTitleKey=/m, 'Finds suppression is retained');

assert.match(read('src/domain/admin-query.js'), /export function filmQueueMatches/, 'queue-scoped search is retained');
const leftoverScopedAdminQuery = walk('tests').filter(file => {
  const text = read(file);
  return /scoped\(\s*['"]src\/domain\/admin-query\.js['"]/.test(text) || /\['src\/domain\/admin-query\.js','AdminQuery'\]/.test(text);
});
assert.deepEqual(leftoverScopedAdminQuery, [], 'AdminQuery tests must use scopedImports with FilmSearch: ' + leftoverScopedAdminQuery.join('; '));

// Class 2: loadDiscoveryAuthority already leaf()-declares FilmSearch. Re-scoping it in that world is a SyntaxError.
const leftoverDiscoveryFilmSearch = walk('tests').filter(file => {
  if (!file.endsWith('.mjs')) return false;
  const text = read(file);
  const load = text.search(/\bloadDiscoveryAuthority\s*\(/);
  if (load < 0) return false;
  return /scoped(?:Availability)?\(\s*['"]src\/domain\/film-search\.js['"]\s*,\s*['"]FilmSearch['"]\s*\)/.test(text.slice(load));
});
assert.deepEqual(leftoverDiscoveryFilmSearch, [], 'loadDiscoveryAuthority already scopes FilmSearch: ' + leftoverDiscoveryFilmSearch.join('; '));

// Class 1: production index.html loads /film-search.js before /app.js. A client vm that evals the shipped
// public/app.js must inject FilmSearch in that evaluation, or into the same context first.
function runInContextCalls(text) {
  const calls = [];
  let from = 0;
  while (from < text.length) {
    const at = text.indexOf('runInContext(', from);
    if (at < 0) break;
    let p = at + 'runInContext('.length;
    let depth = 1, inStr = null, escaped = false, inRe = false, reClass = false;
    const parts = [];
    let cur = p;
    for (; p < text.length && depth > 0; p++) {
      const c = text[p];
      if (inStr) {
        if (escaped) { escaped = false; continue; }
        if (c === '\\') { escaped = true; continue; }
        if (c === inStr) inStr = null;
        continue;
      }
      if (inRe) {
        if (escaped) { escaped = false; continue; }
        if (c === '\\') { escaped = true; continue; }
        if (c === '[' && !reClass) { reClass = true; continue; }
        if (c === ']' && reClass) { reClass = false; continue; }
        if (c === '/' && !reClass) { inRe = false; continue; }
        continue;
      }
      if (c === '"' || c === "'" || c === '`') { inStr = c; continue; }
      if (c === '/' && !inStr) {
        const prev = text.slice(at, p).trim().slice(-1);
        if ('=(,:;!&|?{['.includes(prev) || prev === '') { inRe = true; continue; }
      }
      if (c === '(') depth++;
      else if (c === ')') {
        depth--;
        if (depth === 0) { parts.push(text.slice(cur, p)); break; }
      } else if (c === ',' && depth === 1) {
        parts.push(text.slice(cur, p));
        cur = p + 1;
      }
    }
    calls.push({at, args: parts.map(s => s.trim())});
    from = at + 1;
  }
  return calls;
}
function assignRhs(text, name, before) {
  const slice = text.slice(0, before);
  const matches = [...slice.matchAll(new RegExp('(?:const|let)\\s+' + name + '\\s*=\\s*', 'g'))];
  if (!matches.length) return '';
  const start = matches[matches.length - 1].index + matches[matches.length - 1][0].length;
  let p = start, depth = 0, inStr = null, escaped = false, inRe = false, reClass = false;
  for (; p < text.length; p++) {
    const c = text[p];
    if (inStr) {
      if (escaped) { escaped = false; continue; }
      if (c === '\\') { escaped = true; continue; }
      if (c === inStr) inStr = null;
      continue;
    }
    if (inRe) {
      if (escaped) { escaped = false; continue; }
      if (c === '\\') { escaped = true; continue; }
      if (c === '[' && !reClass) { reClass = true; continue; }
      if (c === ']' && reClass) { reClass = false; continue; }
      if (c === '/' && !reClass) { inRe = false; continue; }
      continue;
    }
    if (c === '"' || c === "'" || c === '`') { inStr = c; continue; }
    if (c === '/' && '=(,:;!&|?{['.includes(text.slice(0, p).trim().slice(-1))) { inRe = true; continue; }
    if (c === '(' || c === '{' || c === '[') depth++;
    else if (c === ')' || c === '}' || c === ']') depth--;
    else if (c === ';' && depth <= 0) return text.slice(start, p);
  }
  return text.slice(start);
}
function hasFilmSearchFold(s) {
  return /['"]src\/domain\/film-search\.js['"]\s*,\s*['"]FilmSearch['"]/.test(s)
    || /\bFOLD\b/.test(s);
}
function evalsShippedApp(s) {
  return /readFileSync\(\s*['"]public\/app\.js['"]/.test(s)
    || /app\.replace\(\s*\/init/.test(s);
}
const leftoverAppVm = walk('tests').filter(file => {
  if (!file.endsWith('.mjs')) return false;
  const text = read(file);
  const foldedCtx = new Set();
  for (const call of runInContextCalls(text)) {
    const arg = call.args[0] || '';
    const ctx = (call.args[1] || '').replace(/[^\w].*$/, '');
    const rhs = /^[A-Za-z_][A-Za-z0-9_]*$/.test(arg) ? assignRhs(text, arg, call.at) : '';
    const source = arg + '\n' + rhs;
    if (hasFilmSearchFold(source) || (/\bAVAILABILITY(?:_LIB)?\b/.test(source) && /film-search\.js/.test(text))) {
      if (ctx) foldedCtx.add(ctx);
    }
    if (!evalsShippedApp(source) && !/helperSource/.test(source)) continue;
    if (!evalsShippedApp(source) && /helperSource/.test(source) && !/public\/app\.js/.test(source)) continue;
    if (hasFilmSearchFold(source) || (ctx && foldedCtx.has(ctx))) continue;
    if (/\bAVAILABILITY(?:_LIB)?\b/.test(source) && /film-search\.js/.test(text)) continue;
    return true;
  }
  return false;
});
assert.deepEqual(leftoverAppVm, [], 'app.js VMs must load FilmSearch first: ' + leftoverAppVm.join('; '));
// AIR-858 exit proof: no runtime file may define, call or name the retired document-decoding owner map or its cache.
const ownerMap = walk('src').concat(walk('public')).filter(file => /memberTmdb(Owners|Cache)/.test(read(file)));
assert.deepEqual(ownerMap, [], 'the retired EPG owner map is back: ' + ownerMap.join('; '));
// The trust rule it shared with the publisher stays on the typed source reference.
assert.match(read('src/published-epg.js'), /export function memberSourceRefs\(film\)\{[\s\S]*?link\?\.status==='resolved'&&link\.link\?\.type==='movie'/, 'publisher source refs keep the trust rule');

// AIR-858 part A: the published-member point read has no caller and must not return.
const memberRead = walk('src').concat(walk('public')).filter(file => /PublishedEpg\.isMember\b|function isMember\b|import\s*\{[^}]*\bisMember\b[^}]*\}/.test(read(file)));
assert.deepEqual(memberRead, [], 'the retired published-member read is back: ' + memberRead.join('; '));
// AIR-858 part A: the next Hot rows take `hot` from the queue lane, never from show fields of the admission payload.
const discovery = read('src/discovery.js');
const hotRows = discovery.match(/^async function nextHotRows\([\s\S]*?\n\}/m)[0];
assert.doesNotMatch(hotRows, /filmIsHot|candidateIsHot|\bshows\b|epgLastAiring|lastAiring/, 'nextHotRows reads no show field');
const trap = {id: 'tmdb_6', title: 'Six', tmdbId: '6', get shows() { throw new Error('show read'); }, get epgLastAiring() { throw new Error('show read'); }};
const nextHotRows = new Function('catalogFilmById', hotRows + '\nreturn nextHotRows;')((catalog, id) => catalog[id]);
assert.deepEqual(await nextHotRows({}, {computed: false}, ['tmdb_6', 'tmdb_missing'], {tmdb_6: trap}), [
  {filmId: 'tmdb_6', title: 'Six', tmdbId: '6', hot: true, discoveredAt: null},
  {filmId: 'tmdb_missing', title: null, tmdbId: null, hot: true, discoveredAt: null},
]);
// `hot: true` rests on this: both routes of the queue read hand over hot-lane ids only.
const enrichment = read('src/enrichment.js');
const queueRead = enrichment.match(/^async function pipelineQueueRead\([\s\S]*?\n\}/m)[0];
assert.equal(queueRead.match(/nextIds:\(persisted\?\.pending\|\|\[\]\)\.slice\(0,persisted\?\.priorityCount\|\|0\)/g)?.length, 2, 'the queue document route passes the hot prefix');
assert.match(queueRead, /nextIds:\(page\?\.items\|\|\[\]\)\.filter\(item=>item\.lane==='hot'\)/, 'the computed route passes the hot lane');

const adminRead = read('src/admin/read.js');
assert.match(adminRead, /if\(queue===null\)return adminError\('invalid_query',400\)/, 'GET /api/admin/films?q= without a queue is refused before any read');
assert.doesNotMatch(adminRead, /consumer-switch GO/, 'the leftover consumer-switch GO comment is retired');
assert.match(adminRead, /Catalogue Film search is GET \/api\/admin\/film-search/);
assert.match(read('src/admin/identity-group-client.js'), /\/api\/admin\/film-search\?q=/, 'identity group title search uses the canonical reader');

assert.match(read('build.mjs'), /assets\['\/film-search\.js'\]/);
assert.match(read('public/index.html'), /<script src="\/film-search\.js"><\/script>/);
const html = read('public/index.html');
assert.ok(html.indexOf('/film-availability.js') < html.indexOf('/film-search.js') && html.indexOf('/film-search.js') < html.indexOf('/catalog-search.js'), 'film-search.js sits between availability and catalog-search');

const runtime = walk('src').concat(walk('public')).filter(file => !file.endsWith('src/domain/film-search.js'));
const leftover = [];
for (const file of runtime) {
  const text = read(file);
  if (/\bADMIN_CANONICAL_CONSUMER_ENABLED\b/.test(text)) leftover.push(file + ': ADMIN_CANONICAL_CONSUMER_ENABLED');
  if (/\bCatalogSearch\.CONSUMER\b/.test(text)) leftover.push(file + ': CatalogSearch.CONSUMER');
  if (file === 'public/catalog-search.js' && /\bconst CONSUMER\b/.test(text)) leftover.push(file + ': CONSUMER');
  if (file === 'public/admin.js' && /params\.set\(['"]search['"]/.test(text)) leftover.push(file + ': writes search=');
}
assert.deepEqual(leftover, [], leftover.join('; '));

console.log('film-search-s10-retirement: ok');
