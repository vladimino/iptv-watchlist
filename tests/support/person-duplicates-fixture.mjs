// AIR-1113: namesakes in a published programme over the real migration chain, the built Worker's Admin read route and the real Admin write route. Offline scratch sqlite only.
import fs from 'node:fs';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';
import {workerBundle} from '../worker-bundle.mjs';
import {world, canonize, seedPerson, ownerName, credit, exec, reindex, counting, INDEX_DDL, q, AT} from './person-search-fixture.mjs';
import {ownerRouteHarness} from './person-owner-route-harness.mjs';

// One human under two ids (Letterboxd and TMDB), another pair of the same kind, two different TMDB People of one name (never offered), a namesake outside the programme, a Person with a name of their own.
export const LB = 'person:actor/john-doe', TMDB = 'person:tmdb_actor/55', LB2 = 'person:actor/jane-roe', TMDB2 = 'person:tmdb_director/77';
export const KEY_A = 'person:tmdb_actor/101', KEY_B = 'person:tmdb_actor/102', OUTSIDE = 'person:actor/john-doe-2', OTHER = 'person:actor/solo';
// The receipt baseline the owner commands settle against (as tests/support/person-owner-fixture.mjs).
const EMPTY = '4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
const BASELINE = "INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'2026-11-11T09:00:00.000Z');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'" + EMPTY + "','" + EMPTY + "','2026-11-11T09:00:01.000Z');";
const PEOPLE = [[LB, 'John Doe', 'actor', 'film:one'], [TMDB, 'John Doe', 'actor', 'film:two'], [LB2, 'Jane Roe', 'director', 'film:two'], [TMDB2, 'Jane Roe', 'director', 'film:three'],
  [KEY_A, 'Sam Poe', 'actor', 'film:one'], [KEY_B, 'Sam Poe', 'actor', 'film:two'], [OTHER, 'Only One', 'actor', 'film:one'], [OUTSIDE, 'John Doe', 'actor', 'film:out']];
const FILMS = [['film:one', 'First Film'], ['film:two', 'Second Film'], ['film:three', 'Third Film'], ['film:out', 'Outside Film']];

// `extra`: more People [[id, name or [names] (one is the original, the rest are stored aliases), role, film]], films [[id, title]] (published when `published`) and co-credits [[personId, film, role, ordinal]].
export async function duplicatesWorld(extra = {}) {
  const people = [...PEOPLE, ...(extra.people || [])], films = [...FILMS, ...(extra.films || [])];
  const file = world();
  exec(file, INDEX_DDL);
  // AIR-1119: the owner's «different people» pairs, the table of migration 0108 as written.
  exec(file, fs.readFileSync('migrations/0108_person_name_check.sql', 'utf8').match(/CREATE TABLE person_duplicate_dismissal[\s\S]*?;\n/)[0]);
  exec(file, BASELINE);
  for (const [id, name] of people) await seedPerson(file, id, [].concat(name));
  ownerName(file, LB2, 'Джейн Роу');
  exec(file, [
    ...films.map(([id, title]) => `INSERT INTO film (id,contract_version,original_title,updated_at) VALUES (${q(id)},1,${q(title)},${q(AT)});INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES (${q(id)},'letterboxd',${q(id.slice(5))},1,0);`),
    ...people.map(([id, , role, film], at) => credit(id, id, film, role, at)),
    ...(extra.credits || []).map(([id, film, role, ordinal]) => credit(id, id, film, role, ordinal)),
    `INSERT INTO published_epg_generation (programme_run_id,phase,published_at,payload_sha256,created_at) VALUES ('run1','published',${q(AT)},'x',${q(AT)});`,
    ...['one', 'two', 'three', ...(extra.published || [])].map((key, at) => `INSERT INTO published_epg_member (programme_run_id,kind,ordinal,film_id) VALUES ('run1','programme',${at},${q(key)});`),
    `INSERT INTO published_epg_document (programme_run_id,kind,ordinal,payload_json) VALUES ('run1','programme',0,${q(JSON.stringify({runId: 'run1', updatedAt: AT, films: []}))});`,
    "UPDATE published_epg_authority SET mode='d1',cutover='open',programme_run_id='run1',generation=1 WHERE id=1;",
    "UPDATE owner_review_authority SET mode='d1',generation=5,writes='open' WHERE id=1;",
  ].join('\n'));
  canonize(file);
  await reindex(file, people.map(([id]) => id));
  exec(file, "INSERT OR REPLACE INTO person_search_state (id,state) VALUES (1,'open');");
  return file;
}

// GET /api/admin/* of the built Worker and POST .../name-review of the real write route, over one scratch database. `fetch` has the shape of the browser fetch.
export function adminHarness(file) {
  const script = fs.readFileSync(workerBundle().index, 'utf8').replace(/^export default /m, 'globalThis.__default=').replace(/^export\s*\{[^}]*\};?/gm, '').replace(/^export\s+/gm, '') + '\nglobalThis.__route=adminReadRoute;';
  const context = vm.createContext({console, crypto: webcrypto, TextEncoder, TextDecoder, URL, URLSearchParams, Response, Request, Headers, fetch: async () => { throw new Error('no network'); }, setTimeout, clearTimeout, AbortController, AbortSignal, atob, btoa, structuredClone});
  vm.runInContext(script, context, {filename: 'admin-person-duplicates.js'});
  const access = counting(file), writes = ownerRouteHarness(file);
  const fetch = async (path, init = {}) => {
    if ((init.method || 'GET') !== 'GET') return writes.fetch(path, init);
    const url = new URL('https://admin.test' + path);
    const response = await context.__route(new context.Request(url), access.env, url);
    return {ok: response.ok, status: response.status, json: () => response.json()};
  };
  return {fetch, access, writes};
}
