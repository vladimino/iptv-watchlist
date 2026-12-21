// Shared fixture of the AIR-936 Admin canonical search tests: the real migration chain over an opened Film/Person marker, a small corpus (a published member, a Film with
// no membership, no show and no rating, a contested id, an unnamed Film, a paged block), `src/admin/read.js` in a bare context with the real reader, detail route and read model
// bound as the namespaces the Worker bundle provides, and a counting stand-in for the snapshot loader. Offline scratch sqlite only.
import {webcrypto} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {d1Standin} from '../d1-standin.mjs';
import {sqliteSync} from '../sqlite-session.mjs';
import * as Index from '../../src/domain/film-search-index.js';
import * as Reader from '../../src/film-search-reader.js';
import * as DetailRoute from '../../src/film-detail-route.js';
import * as CanonicalReadModel from '../../src/canonical-read-model.js';
import * as FilmAggregateResolver from '../../src/film-aggregate-resolver.js';

export {Reader};
export const root = fs.mkdtempSync(path.join(os.tmpdir(), 'iptv-admin-canonical-search-'));
const chain = fs.readdirSync('migrations').filter(name => /^\d{4}_.*\.sql$/.test(name)).sort();
export const sqlite = (file, text) => { const r = sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + text, encoding: 'utf8', maxBuffer: 1 << 28}); if (r.status !== 0) throw new Error(r.stderr); };
const OPEN = "UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1";
export const file = path.join(root, 'admin.sqlite');
sqlite(file, chain.map(name => fs.readFileSync('migrations/' + name, 'utf8')).join('\n'));
sqlite(file, OPEN);
export const T = '2026-12-16T00:00:00.000Z';
const q = value => value == null ? 'NULL' : "'" + String(value).replace(/'/g, "''") + "'";
const inline = ({sql: text, params}) => { let i = 0; return text.replace(/\?/g, () => q(params[i++])); };

// ---- corpus: a published member, a Film with no membership, no show and no rating, a retired-redirect pair, a conflicting id, an unnamed Film ----------------------------------
export const corpus = [
  {id: 'film:m1', original: 'Heat', title: 'Жара', aliases: ['Heat 1995'], claims: [['letterboxd', 'heatlid', 1, 0], ['tmdb', '949', 1, 0]], watch: true},
  {id: 'film:n1', original: 'Nowhere Original', title: 'Нигде', aliases: ['Nowhere Alias'], claims: [['tmdb', '5150', 1, 0]], watch: false},
  {id: 'film:u1', original: null, title: null, aliases: [], claims: [], watch: false},
  {id: 'film:k1', original: 'Contested', title: 'Спорный', aliases: [], claims: [['tmdb', '777', 0, 1]], watch: false},
  {id: 'film:k2', original: 'Contested Other', title: 'Спорный другой', aliases: [], claims: [['tmdb', '777', 0, 1]], watch: false},
];
for (let i = 0; i < 30; i += 1) corpus.push({id: 'film:p' + String(i).padStart(2, '0'), original: 'Page film ' + i, title: 'Страница ' + i, aliases: [], claims: [], watch: false});
let script = '';
for (const item of corpus) {
  script += `INSERT INTO film (id,contract_version,original_title,updated_at) VALUES (${q(item.id)},1,${q(item.original)},${q(T)});INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film',${q(item.id)},1,${q(T)});\n`;
  if (item.title) script += `INSERT INTO film_dimension (film_id,dimension,status,source,source_version,provenance_json,value,authority,updated_at) VALUES (${q(item.id)},'localization','provisional','wikidata','p','{"sources":[]}',${q(item.title)},'automatic',${q(T)});\n`;
  for (const alias of item.aliases) script += `INSERT INTO film_alias (film_id,kind,value) VALUES (${q(item.id)},'alias',${q(alias)});\n`;
  for (const [scheme, value, trusted, conflicting] of item.claims) script += `INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES (${q(item.id)},${q(scheme)},${q(value)},${trusted},${conflicting});\n`;
  if (item.watch) script += `INSERT INTO watchlist_film (film_id,updated_at) VALUES (${q(item.id)},${q(T)});\n`;
  const rows = Index.buildFilmSearchRows({filmId: item.id, displayTitle: item.title, originalTitle: item.original, aliases: item.aliases});
  script += Index.planFilmSearchReplace(rows).map(inline).join(';\n') + ';\n';
}
sqlite(file, script);
export const rowStats = {read: 0, written: 0};

// ---- the Admin read module in a bare context ----------------------------------------------------------------------------------------------------------------------------------
export const counters = {snapshot: 0};
export const stubSnapshot = {
  tuple: {programmeRunId: 'run-1', generationEtag: 'g1', programmeEtag: 'p1', titlesVersion: null, peopleVersion: null, reviewsVersion: null},
  filmPersonGate: null,
  records: {films: [{id: 'film:heatlid', storedId: 'heatlid', preferred: 'Жара', originalTitle: 'Heat', aliases: [], externalIds: [{scheme: 'letterboxd', value: 'heatlid', trusted: true, conflicting: false}, {scheme: 'tmdb', value: '949', trusted: true, conflicting: false}]}]},
};
export const context = vm.createContext({
  Response, Request, Headers, URL, URLSearchParams, Date, Intl, Map, Set, JSON, Promise, Object, Array, Number, String, Error, TextEncoder, TextDecoder, Uint8Array, crypto: webcrypto, console,
  json: (body, status = 200) => new Response(JSON.stringify(body), {status, headers: {'content-type': 'application/json'}}),
  FilmSearchReader: Reader, FilmDetailRoute: DetailRoute, CanonicalReadModel, FilmAggregateResolver,
  fetch: () => { throw new Error('network must not be touched'); },
});
vm.runInContext(fs.readFileSync('src/admin/read.js', 'utf8'), context);
context.__count = () => { counters.snapshot += 1; };
context.__snapshot = () => stubSnapshot;
vm.runInContext('adminLoadSnapshot=async()=>{__count();return __snapshot();}', context);
export const env = {DB: d1Standin(file, {rowStats}), BUCKET: new Proxy({}, {get() { throw new Error('object storage must not be touched'); }})};
export const get = async (pathAndQuery, method = 'GET') => {
  const url = new URL('https://example.test' + pathAndQuery);
  const response = await vm.runInContext('adminReadRoute', context)(new Request(url, {method}), env, url);
  return {status: response.status, body: await response.json()};
};


export const adminContext = context;
