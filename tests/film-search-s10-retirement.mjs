// AIR-940 (ADR 0243 S10): inventory that the leftover search/status dual paths are gone.
// Zero hits: private Latin NFD folds in Main and Admin, consumer constants, Admin `?search=canonical` dual path,
// document-based HTML status. Retained on purpose: Finds `findsTitleKey`, queue snapshot `AdminQuery.searchFilms`,
// EPG `memberTmdbOwners`, programme browsing.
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
assert.match(adminClient, /function adminCanonicalOn\(state\)\{return !!state&&!state\.queue;\}/, 'the Film catalogue is canonical unless a quality queue is chosen');

const adminPage = read('public/admin.js');
assert.doesNotMatch(adminPage, /params\.set\(['"]search['"]/, 'the page no longer writes search=canonical');
assert.match(adminPage, /canonical: !\(url\.searchParams\.get\('queue'\) \?\? ''\)/, 'a leftover search=canonical bookmark is ignored');

assert.match(read('public/app.js'), /^function normalizeSearch\(value\)\{return FilmSearch\.normalizeFilmSearchText\(value\);\}$/m);
assert.doesNotMatch(read('public/app.js'), /\.normalize\('NFD'\)/);
assert.match(read('src/domain/admin-query.js'), /^import \{normalizeFilmSearchText as fold\} from '\.\/film-search\.js';$/m);
assert.doesNotMatch(read('src/domain/admin-query.js'), /\.normalize\('NFD'\)/);

const worker = read('src/worker.js');
const status = worker.match(/async function filmDocumentStatus\(env,id\)\{[\s\S]*?\n\}/)[0];
assert.doesNotMatch(status, /memberTmdbOwners|isMember|catalogFilmIdentity/, 'HTML status does not read a published document');
assert.match(status, /FilmDetailRoute\.filmDetailVerdict/, 'HTML status is the identity verdict');
assert.match(status, /return 200/, 'a missing FilmDetailRoute fails closed as HTML 200');
assert.match(worker, /^const findsTitleKey=/m, 'Finds suppression is retained');

assert.match(read('src/domain/admin-query.js'), /export function searchFilms/, 'queue snapshot search is retained');
const leftoverScopedAdminQuery = walk('tests').filter(file => {
  const text = read(file);
  return /scoped\(\s*['"]src\/domain\/admin-query\.js['"]/.test(text) || /\['src\/domain\/admin-query\.js','AdminQuery'\]/.test(text);
});
assert.deepEqual(leftoverScopedAdminQuery, [], 'AdminQuery tests must use scopedImports with FilmSearch: ' + leftoverScopedAdminQuery.join('; '));
assert.match(read('src/published-epg.js'), /export async function memberTmdbOwners/, 'EPG owner map is retained');

const adminRead = read('src/admin/read.js');
assert.match(adminRead, /if\(kind==='film'&&query!==null&&queue===null\)return adminError\('invalid_query',400\)/, 'GET /api/admin/films?q= without a queue is refused before the snapshot load');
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
