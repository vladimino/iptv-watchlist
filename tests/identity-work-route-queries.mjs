import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-623: the D1 queries of the WHOLE route GET /api/admin/identity-work, counted on the real production bundle (the harness of the GET
// side-effect audit) against a D1 stand-in at admission marker `d1`: the candidate lane, the Limbo lanes and everything the route reads
// around them. This is the measured basis of the route reserve for the archive evidence read; it is not a proof for a larger world, so the
// world is stated next to every number. The route is read only: the audit sees no write.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {createHash} from 'node:crypto';
import {buildScenario, loadBundle, Probe} from './get-write-audit-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {OBSERVATION_INDEX_MAX_ITEMS} from '../src/domain/discovery-observation-index.js';
import {REQUEST_BUDGET, ROUTE_QUERY_RESERVE} from '../src/identity-work-archive-evidence-read.js';

const bundle = await loadBundle();
const probe = Probe(bundle);
const scenario = await buildScenario('d1');
const sql = text => {const r = sqliteSync(['-bail', scenario.dbFile], {input: 'PRAGMA foreign_keys=ON;\n' + text, encoding: 'utf8', maxBuffer: 1 << 27}); assert.equal(r.status, 0, r.stderr);};
// The audit scenarios leave the Ratings domain uninstalled. The admission documents live in it at marker `d1`, so it is installed again exactly as migration 0010 creates it.
const ratings = fs.readFileSync('migrations/0010_ratings_authority.sql', 'utf8').split('\n');
sql(ratings.slice(53, 83).join('\n') + '\n' + ratings.slice(92, 95).join('\n'));
const STAMP = '2026-12-02T10:00:00.000Z';
const q = text => "'" + String(text).replace(/'/g, "''") + "'";
const sha256 = text => createHash('sha256').update(text).digest('hex');
const setDoc = (key, value) => {const body = JSON.stringify(value); sql('DELETE FROM ratings_document WHERE key=' + q(key) + ';INSERT INTO ratings_document (key,part,body,etag,updated_at) VALUES (' + q(key) + ',0,' + q(body) + ',' + q(sha256(body)) + ',' + q(STAMP) + ')');};
sql("UPDATE ratings_domain_authority SET mode='d1', cutover='open', generation=3; UPDATE letterboxd_admission_authority SET mode='closed',generation=1; UPDATE letterboxd_admission_authority SET mode='d1',generation=2,activated_at='" + STAMP + "'");
const SHA = 'a'.repeat(64);
const KEY = 'letterboxd/imports/' + SHA + '/rated-candidates.json';
const entry = key => ({key, etag: 'e', bytes: 2, sha256: sha256('{}')});
const keys = [entry(KEY)];
const CODES = 703;
const candidates = Object.fromEntries(Array.from({length: CODES}, (_, i) => {const code = 'c' + String(i).padStart(5, '0'); return [code, {code, state: 'verified', reason: null, name: 'F ' + code, year: 2001, rating: 4, chunk: 0, observedAt: STAMP, registeredAt: STAMP}];}));
setDoc(KEY, {schemaVersion: 1, archiveSha256: SHA, candidates, checkpoint: {cursor: null, stopped: null}});
setDoc('letterboxd/imports/documents-manifest.json', {schemaVersion: 1, complete: true, count: keys.length, keys, inventorySha256: sha256(JSON.stringify(keys))});

const measure = async path => {
 const result = await probe.run(scenario, [path, {method: 'GET'}]);
 assert.equal(result.status, 200, path + ' ' + result.status + ' ' + String(result.body).slice(0, 200));
 assert.deepEqual(result.d1, [], 'the route wrote to D1');
 assert.deepEqual(result.r2, [], 'the route wrote to R2');
 return {queries: result.queries, r2Reads: result.r2Reads.length, body: JSON.parse(result.body)};
};
const candidateLane = await measure('/api/admin/identity-work?type=letterboxd_rated_candidate&archive=' + SHA + '&limit=25');
const allLanes = await measure('/api/admin/identity-work?limit=25');
const limboOnly = await measure('/api/admin/identity-work?type=film&limit=25');
// The documented figures are pinned: a change on main that moves them fails here and forces a doc update
// (docs/reference/domain/identity-work-inventory.md, docs/evidence/letterboxd/air-623-archive-evidence-readiness-2026-12-01.md).
assert.equal(candidateLane.queries, 31, 'documented candidate lane figure');
assert.equal(limboOnly.queries, 2, 'documented film lane figure');
assert.equal(allLanes.queries, 47, 'documented all-lanes figure');
assert.equal(candidateLane.body.coverage.letterboxd_rated_candidate.page.state, 'read_whole');
assert.equal(candidateLane.body.rows.length, 25);
// The all-lanes request has to reach the candidate document too, and cover every lane the route has, or its count would not include them.
assert.deepEqual(Object.keys(allLanes.body.coverage).sort(), ['diary_identity', 'epg_observation', 'film', 'letterboxd_rated_candidate', 'watchlist_admission']);
assert.equal(allLanes.body.coverage.letterboxd_rated_candidate.page.state, 'read_whole');
assert.equal(allLanes.body.rows.some(row => row.type === 'letterboxd_rated_candidate'), true);
console.log('identity-work route at marker d1 (703 verified candidates in the page archive, audit Limbo world): candidate lane ' + candidateLane.queries + ' D1 queries, film lane only ' + limboOnly.queries + ', all lanes ' + allLanes.queries + '; R2 reads ' + candidateLane.r2Reads + ' / ' + limboOnly.r2Reads + ' / ' + allLanes.r2Reads);
// The audit world has no Discovery observations. Limbo reads the shows of its observations in statements of SHOW_READ_CHUNK keys and the index
// is capped, so a full index adds at most ceil(cap / chunk) statements. That is derived from the code's own two constants, not measured. It is the one
// extrapolation here: the other variable reads of the route (the Limbo issue reads, the Watchlist admission page, the diary document) are not shown bounded by
// this fixture, so the result is an estimate for this world and not a universal bound.
const authoritySource = fs.readFileSync('src/discovery-authority.js', 'utf8');
const bindCap = Number(/const BIND_CAP\s*=\s*(\d+)/.exec(authoritySource)?.[1]);
assert.match(authoritySource, /const SHOW_READ_CHUNK\s*=\s*BIND_CAP\s*-\s*20\s*;/);
const chunk = bindCap - 20;
assert.equal(Number.isInteger(chunk) && chunk > 0, true);
const fullIndex = Math.ceil(OBSERVATION_INDEX_MAX_ITEMS / chunk);
const estimateAllLanes = allLanes.queries + fullIndex;
console.log('estimate for the whole route: ' + allLanes.queries + ' measured on this fixture + ' + fullIndex + ' extrapolated for a full observation index (' + OBSERVATION_INDEX_MAX_ITEMS + ' / ' + chunk + ') = ' + estimateAllLanes + ' against a reserve of ' + ROUTE_QUERY_RESERVE);
// The reserve has to cover the biggest request of the route, with the evidence read on top.
assert.equal(fullIndex, 38, 'documented extrapolation');
assert.equal(estimateAllLanes, 85, 'documented estimate');
assert.equal(estimateAllLanes < ROUTE_QUERY_RESERVE, true);
assert.equal(estimateAllLanes + REQUEST_BUDGET.queries < 1000, true);
assert.equal(REQUEST_BUDGET.queries + ROUTE_QUERY_RESERVE, 1000);
probe.restore();
console.log('identity-work-route-queries: ok');
