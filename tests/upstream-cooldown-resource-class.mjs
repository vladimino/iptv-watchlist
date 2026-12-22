// AIR-951 (ADR 0260, Accepted, option B; DORMANT): the Letterboxd resource-class cooldown. Offline: the real migration chain plus the staged unnumbered package on a scratch sqlite D1 stand-in, injected fetch, no network.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import * as U from '../src/upstream-cooldown.js';
import * as Op from '../scripts/upstream-cooldown-mode-production.mjs';
import * as Report from '../scripts/letterboxd-resource-class-evidence-report.mjs';

const H = init => new Headers(init);
const NOW = Date.parse('2026-12-16T15:41:00Z');
const STAGED = fs.readFileSync('migrations/staged/upstream-cooldown-resource-class.sql', 'utf8');
const DIARY = 'https://letterboxd.com/demo-user/diary/', DIARY2 = 'https://letterboxd.com/demo-user/diary/page/2/', WATCH = 'https://letterboxd.com/demo-user/watchlist/', FILM = 'https://letterboxd.com/film/heat/', BOXD = 'https://boxd.it/abc';
const world = ({mode = 'enforce', isolation = 'off', staged = true, rows = '', onBatch = null} = {}) => {
  // the carrier is migration 0083 (AIR-951): the new schema is the full real chain, the old schema is the chain through 0082
  const file = migrated(staged ? Infinity : 82);
  if (mode) sql(file, `INSERT INTO upstream_coordination (id, mode, revision, updated_at) VALUES (1, '${mode}', 1, ${NOW})`);
  if (mode && staged && isolation === 'on') sql(file, "UPDATE upstream_coordination SET resource_isolation='on'");
  if (rows) sql(file, rows);
  const batches = [];
  const db = d1Standin(file, {onBatch, batchMeta: true});
  const spy = {prepare: s => db.prepare(s), batch: async b => {batches.push(b.map(x => x.text)); return db.batch(b);}};
  return {file, env: {DB: spy}, db, batches};
};
const rows = file => sql(file, 'SELECT scope, until_at, reason, retry_after_s, set_by FROM upstream_cooldown ORDER BY scope');
const iso = file => sql(file, 'SELECT mode, revision, resource_isolation FROM upstream_coordination')[0];
const answer = (url, status, headers = {}, {finalUrl = url, redirected = false, body = ''} = {}) => ({status, ok: status >= 200 && status < 300, headers: H(headers), url: finalUrl, redirected, text: async () => body});
const CHALLENGE = {'cf-mitigated': 'challenge'};
// One request through a fresh coordinator: guard, then the status/header record `after` exactly like the callers do.
const request = async (env, url, response, caller = 'test') => {
  const c = U.createCoordinator(env, {caller, now: () => NOW, traffic: false});
  let skip = null, signal = null;
  try {const r = await c.guard(async () => response)(url, {}); signal = await c.after(U.scopeOfUrl(url), {status: r.status, headers: r.headers, html: ''});} catch (e) {if (e.code !== 'upstream_cooldown') throw e; skip = e;}
  return {skip, signal, c};
};
const probe = async (env, url) => {try {await U.createCoordinator(env, {caller: 'probe', now: () => NOW, traffic: false}).guard(async () => answer(url, 200))(url, {}); return null;} catch (e) {if (e.code !== 'upstream_cooldown') throw e; return e;}};

// ---- 1. classification of a URL --------------------------------------------------------------------------------------------------------------------
assert.equal(U.classOfUrl(DIARY), 'letterboxd:diary');
assert.equal(U.classOfUrl(DIARY2), 'letterboxd:diary');
assert.equal(U.classOfUrl('https://www.letterboxd.com/demo-user/diary/'), 'letterboxd:diary');
assert.equal(U.classOfUrl(WATCH), 'letterboxd:watchlist');
// ADR 0275 decision 7: the profile feed is a Diary URL.
assert.equal(U.classOfUrl('https://letterboxd.com/demo-user/rss/'), 'letterboxd:diary');
assert.equal(U.classOfUrl('https://letterboxd.com/demo-user/rss'), 'letterboxd:diary');
assert.equal(U.classOfUrl('https://letterboxd.com/film/rss/'), null);
assert.equal(U.classOfUrl('https://letterboxd.com/demo-user/watchlist/page/3/'), 'letterboxd:watchlist');
for (const general of [FILM, BOXD, 'https://letterboxd.com/demo-user/', 'https://letterboxd.com/demo-user/films/', 'https://letterboxd.com/film/diary/', 'https://letterboxd.com/cdn-cgi/challenge-platform/x', 'https://letterboxd.com/list/diary/', 'https://example.com/demo-user/diary/', 'https://api.themoviedb.org/3/x', 'http://letterboxd.com/demo-user/diary/', 'not a url', 'https://letterboxd.com/demo-user/diaryx/'])
  assert.equal(U.classOfUrl(general), null, general);
assert.deepEqual([...U.CLASS_KEYS], ['letterboxd:diary', 'letterboxd:watchlist']);
assert.deepEqual([...U.WRITABLE_CLASSES], ['letterboxd:diary'], 'the Watchlist class is read-only');
assert.deepEqual([...U.SCOPES], ['tmdb', 'letterboxd', 'wikidata'], 'the access scopes are unchanged');

// ---- 2. the staged package -------------------------------------------------------------------------------------------------------------------------
{
  const w = world({mode: null, staged: false});
  sql(w.file, `INSERT INTO upstream_cooldown (scope, until_at, reason, retry_after_s, set_by, updated_at) VALUES ('letterboxd', ${NOW + 5000}, 'challenge', NULL, 'diary', ${NOW}), ('tmdb', ${NOW + 7000}, 'rate_limited', 60, 'x', ${NOW})`);
  sql(w.file, `INSERT INTO upstream_coordination (id, mode, revision, updated_at) VALUES (1, 'enforce', 4, ${NOW})`);
  const before = rows(w.file);
  assert.throws(() => sql(w.file, `INSERT INTO upstream_cooldown VALUES ('letterboxd:diary', 1, 'challenge', NULL, 'x', 1)`), /CHECK/, 'before the package a class key is refused');
  assert.equal(sqliteSync(['-bail', w.file], {input: STAGED, encoding: 'utf8'}).status, 0);
  assert.deepEqual(rows(w.file), before, 'existing rows are copied unchanged');
  assert.equal(iso(w.file).resource_isolation, 'off', 'an existing coordination row reads off');
  assert.deepEqual(sql(w.file, "SELECT name FROM sqlite_master WHERE type='trigger' AND name LIKE 'upstream_cooldown%' ORDER BY name").map(r => r.name), ['upstream_cooldown_monotonic', 'upstream_cooldown_no_delete']);
  sql(w.file, `INSERT INTO upstream_cooldown VALUES ('letterboxd:diary', ${NOW + 1}, 'challenge', NULL, 'x', 1)`);
  sql(w.file, `INSERT INTO upstream_cooldown VALUES ('letterboxd:watchlist', ${NOW + 1}, 'challenge', NULL, 'x', 1)`);
  assert.throws(() => sql(w.file, `INSERT INTO upstream_cooldown VALUES ('letterboxd:other', 1, 'challenge', NULL, 'x', 1)`), /CHECK/);
  assert.throws(() => sql(w.file, "UPDATE upstream_cooldown SET until_at = 0 WHERE scope = 'letterboxd:diary'"), /shortened/, 'monotonic trigger recreated');
  assert.throws(() => sql(w.file, "DELETE FROM upstream_cooldown"), /no_delete/, 'no-delete trigger recreated');
  assert.throws(() => sql(w.file, "UPDATE upstream_coordination SET resource_isolation = 'maybe'"), /CHECK/);
  assert.equal(sqliteSync(['-bail', w.file], {input: STAGED, encoding: 'utf8'}).status !== 0, true, 'a second apply is refused');
}

// ---- 3. writing: a plain Diary challenge with the switch on and enforce writes ONLY the class row -----------------------------------------------------
{
  const w = world({isolation: 'on'});
  const r = await request(w.env, DIARY, answer(DIARY, 403, CHALLENGE));
  assert.equal(r.signal.reason, 'challenge');
  assert.deepEqual(rows(w.file).map(x => [x.scope, x.until_at, x.reason, x.set_by]), [['letterboxd:diary', NOW + 900000, 'challenge', 'test']], 'class row only, no general row');
  assert.equal(w.batches.length, 1); assert.ok(w.batches[0].length <= 3, 'at most three statements');
  // reads: Diary URL and general URLs blocked by the class row; the Watchlist class is NOT blocked
  assert.equal((await probe(w.env, DIARY2))?.key, 'letterboxd:diary');
  assert.equal((await probe(w.env, FILM))?.key, 'letterboxd:diary', 'a general URL is blocked by ANY class row');
  assert.equal((await probe(w.env, BOXD))?.key, 'letterboxd:diary');
  assert.equal(await probe(w.env, WATCH), null, 'the Watchlist request is sent: the class row does not block it');
  const e = await probe(w.env, DIARY);
  assert.equal(e.scope, 'letterboxd'); assert.equal(e.key, 'letterboxd:diary'); assert.equal(e.reason, 'challenge'); assert.equal(e.until, NOW + 900000);
  const direct = await U.createCoordinator(w.env, {caller: 'd', now: () => NOW}).peek('letterboxd');
  assert.equal(direct.skip, true, 'a direct peek without a URL is a general read'); assert.equal(direct.key, 'letterboxd:diary');
  // other scopes are independent
  const tmdb = await U.createCoordinator(w.env, {caller: 't', now: () => NOW}).peek('tmdb'); assert.equal(tmdb.skip, false);
}

// ---- 4. everything else writes the GENERAL row ------------------------------------------------------------------------------------------------------
const generalCases = [
  ['a Watchlist challenge', WATCH, () => answer(WATCH, 403, CHALLENGE)],
  ['a 429 with a challenge header', DIARY, () => answer(DIARY, 429, CHALLENGE)],
  ['a 403 challenge with Retry-After', DIARY, () => answer(DIARY, 403, {...CHALLENGE, 'retry-after': '120'})],
  ['a plain 429', DIARY, () => answer(DIARY, 429)],
  ['a 429 with Retry-After', DIARY, () => answer(DIARY, 429, {'retry-after': '90'})],
  ['a plain 403', DIARY, () => answer(DIARY, 403)],
  ['a general URL challenge', FILM, () => answer(FILM, 403, CHALLENGE)],
  ['a boxd.it challenge', BOXD, () => answer(BOXD, 403, CHALLENGE)],
  ['a redirect to the Watchlist class', DIARY, () => answer(DIARY, 403, CHALLENGE, {finalUrl: WATCH, redirected: true})],
  ['a redirect to another host', DIARY, () => answer(DIARY, 403, CHALLENGE, {finalUrl: 'https://example.com/diary/', redirected: true})],
  ['a redirect to /cdn-cgi/', DIARY, () => answer(DIARY, 403, CHALLENGE, {finalUrl: 'https://letterboxd.com/cdn-cgi/challenge-platform/x', redirected: true})],
  ['an unparseable final URL', DIARY, () => answer(DIARY, 403, CHALLENGE, {finalUrl: 'not a url', redirected: true})],
  ['a response without a final URL', DIARY, () => answer(DIARY, 403, CHALLENGE, {finalUrl: ''})]
];
for (const [name, url, make] of generalCases) {
  const w = world({isolation: 'on'});
  await request(w.env, url, make());
  assert.deepEqual(rows(w.file).map(x => x.scope), ['letterboxd'], name + ' writes the general row only');
  assert.equal(iso(w.file).resource_isolation, 'on', name + ' with no class row active does not revoke');
}
{ // no context at all (a caller that did not fetch through the coordinator): general
  const w = world({isolation: 'on'});
  const c = U.createCoordinator(w.env, {caller: 'bare', now: () => NOW, traffic: false});
  await c.after('letterboxd', {status: 403, headers: H(CHALLENGE), html: ''});
  assert.deepEqual(rows(w.file).map(x => x.scope), ['letterboxd'], 'missing request context is general');
}
// switch off, observe, off: no class row
for (const [name, opts] of [['the switch off', {isolation: 'off'}], ['the column absent', {staged: false}]]) {
  const w = world(opts);
  await request(w.env, DIARY, answer(DIARY, 403, CHALLENGE));
  assert.deepEqual(rows(w.file).map(x => x.scope), ['letterboxd'], name + ': general row, today\'s behaviour');
}
{
  const w = world({mode: 'observe', isolation: 'on'});
  const r = await request(w.env, DIARY, answer(DIARY, 403, CHALLENGE));
  assert.deepEqual(rows(w.file).map(x => x.scope), ['letterboxd'], 'observe writes general as today');
  assert.equal(w.batches.length, 0, 'observe stays a single statement'); assert.equal(r.skip, null);
  const again = await request(w.env, DIARY, answer(DIARY, 200)); assert.equal(again.skip, null, 'observe skips nothing');
}
{
  const w = world({mode: null});
  sql(w.file, "SELECT 1");
  const log = []; const calls = w.db.calls;
  const before = calls.queries;
  await request(w.env, DIARY, answer(DIARY, 403, CHALLENGE));
  assert.equal(rows(w.file).length, 0, 'off writes nothing'); assert.equal(calls.queries - before, 1, 'off reads only the mode row');
}

// ---- 5. the live fence: a cached switch cannot write a class row after it went off; general active => general extension --------------------------------
{
  let flip = null;
  const w = world({isolation: 'on', onBatch: () => flip && flip()});
  flip = () => {flip = null; sql(w.file, "UPDATE upstream_coordination SET resource_isolation='off', revision=revision+1");};
  const r = await request(w.env, DIARY, answer(DIARY, 403, CHALLENGE));
  assert.equal(r.signal.reason, 'challenge');
  assert.deepEqual(rows(w.file).map(x => x.scope), ['letterboxd'], 'the cached `on` could not write a class row after the switch went off: the fenced no-op became a general write');
  assert.equal(w.batches.at(-1).length, 2);
}
{ // a same-class late reply while a general row became active meanwhile extends the general row
  const w = world({isolation: 'on'});
  const c = U.createCoordinator(w.env, {caller: 'late', now: () => NOW, traffic: false});
  const r = answer(DIARY, 403, CHALLENGE);
  await c.guard(async () => {sql(w.file, `INSERT INTO upstream_cooldown VALUES ('letterboxd', ${NOW + 60000}, 'rate_limited', NULL, 'watchlist', ${NOW})`); return r;})(DIARY, {});
  await c.after('letterboxd', {status: 403, headers: r.headers, html: ''});
  assert.deepEqual(rows(w.file).map(x => x.scope), ['letterboxd'], 'no class row while a general row is active');
  assert.equal(rows(w.file)[0].until_at, NOW + 900000, 'the general row is extended');
}

// ---- 6. escalation: a sibling signal folds every active class deadline and revokes the switch --------------------------------------------------------
{
  const w = world({isolation: 'on', rows: `INSERT INTO upstream_cooldown VALUES ('letterboxd:diary', ${NOW + 800000}, 'challenge', NULL, 'diary', ${NOW})`});
  // a Watchlist 429 (Retry-After 60) while only the Diary class row is active: the Watchlist request is sent (R1), its 429 escalates
  const r = await request(w.env, WATCH, answer(WATCH, 429, {'retry-after': '60'}), 'watchlist');
  assert.equal(r.skip, null, 'the Watchlist request is sent while only the Diary class row is active');
  const g = rows(w.file).find(x => x.scope === 'letterboxd');
  assert.equal(g.until_at, NOW + 800000, 'general until = MAX(signal deadline, active class rows)');
  assert.deepEqual(iso(w.file), {mode: 'enforce', revision: 2, resource_isolation: 'off'}, 'the switch is revoked durably, revision + 1');
  assert.ok(w.batches.at(-1).length <= 3);
  // escalation stands: after the general row expires a class write is not restored
  const later = world({isolation: 'off'});
  await request(later.env, DIARY, answer(DIARY, 403, CHALLENGE));
  assert.deepEqual(rows(later.file).map(x => x.scope), ['letterboxd']);
}
{ // a signal on a non-Diary request with the switch already revoked folds but does not revoke again
  const w = world({isolation: 'off', rows: `INSERT INTO upstream_cooldown VALUES ('letterboxd:diary', ${NOW + 800000}, 'challenge', NULL, 'diary', ${NOW})`});
  await request(w.env, WATCH, answer(WATCH, 403, CHALLENGE), 'watchlist');
  assert.equal(rows(w.file).find(x => x.scope === 'letterboxd').until_at, NOW + 900000);
  assert.equal(iso(w.file).revision, 1, 'no second revocation');
}
{ // a Diary 429 while a Diary class row is active: general write folded, the switch stays on
  const w = world({isolation: 'on', rows: `INSERT INTO upstream_cooldown VALUES ('letterboxd:diary', ${NOW + 800000}, 'challenge', NULL, 'diary', ${NOW})`});
  await request(w.env, DIARY, answer(DIARY, 429, {'retry-after': '60'}), 'diary-late');
  assert.equal(iso(w.file).resource_isolation, 'on');
}

// ---- 7. reads honour an existing class row whatever the switch says ----------------------------------------------------------------------------------
{
  const row = `INSERT INTO upstream_cooldown VALUES ('letterboxd:diary', ${NOW + 500000}, 'challenge', NULL, 'diary', ${NOW})`;
  for (const [name, opts] of [['switch off', {isolation: 'off'}], ['switch on', {isolation: 'on'}]]) {
    const w = world({...opts, rows: row});
    assert.equal((await probe(w.env, DIARY))?.key, 'letterboxd:diary', name);
    assert.equal((await probe(w.env, FILM))?.key, 'letterboxd:diary', name);
    assert.equal(await probe(w.env, WATCH), null, name);
  }
  // the ONE read statement carries at most three primary keys and returns the latest blocking row
  const w = world({isolation: 'off', rows: `${row}; INSERT INTO upstream_cooldown VALUES ('letterboxd', ${NOW + 700000}, 'rate_limited', 60, 'w', ${NOW})`});
  const seen = []; const spy = {prepare: s => {seen.push(s); return w.db.prepare(s);}, batch: b => w.db.batch(b)};
  const g = await U.readLetterboxdBlock({DB: spy}, null, NOW);
  assert.equal(g.key, 'letterboxd'); assert.equal(g.until, NOW + 700000);
  assert.equal(seen.filter(s => /FROM upstream_cooldown/.test(s)).length, 1, 'one statement');
  assert.equal(await U.readLetterboxdBlock(w.env, 'letterboxd:watchlist', NOW + 800000), null);
  // an observe coordinator reads the general row only
  const ow = world({mode: 'observe', rows: row});
  const peek = await U.createCoordinator(ow.env, {caller: 'o', now: () => NOW}).peek('letterboxd', {url: FILM}); assert.equal(peek.skip, false); assert.equal(peek.wouldSkip, undefined, 'observe: general row only, as today');
}

// ---- 8. failures: fenced no-op vs a real D1 error ------------------------------------------------------------------------------------------------------
{
  const w = world({isolation: 'on'});
  let failed = 0;
  const flaky = {prepare: s => w.db.prepare(s), batch: async b => {failed++; throw new Error('D1_ERROR: boom');}};
  const c = U.createCoordinator({DB: flaky}, {caller: 'flaky', now: () => NOW, traffic: false});
  const r = answer(DIARY, 403, CHALLENGE);
  await c.guard(async () => r)(DIARY, {});
  const signal = await c.after('letterboxd', {status: 403, headers: r.headers, html: ''});
  assert.equal(signal.reason, 'challenge'); assert.equal(failed, 1);
  assert.deepEqual(rows(w.file).map(x => x.scope), ['letterboxd'], 'one separate general-only attempt after a real D1 error; no class row');
  assert.equal(iso(w.file).resource_isolation, 'on', 'a general-only fallback is not a revocation');
  assert.deepEqual([c.snapshot().written, c.snapshot().writeFailed, c.snapshot().fallbackWritten], [0, 1, 1], 'the atomic failure is reported separately from the fallback that landed');
  const dead = {prepare: () => ({bind: () => ({run: async () => {throw new Error('down');}}), run: async () => {throw new Error('down');}, first: async () => {throw new Error('down');}}), batch: async () => {throw new Error('down');}};
  const out = await U.writeLetterboxd({DB: dead}, {reason: 'challenge', seconds: 900, retryAfter: null}, 'x', NOW, {classKey: 'letterboxd:diary', isolation: 'on'});
  assert.equal(out.ok, false, 'no promised write under an outage');
}

// ---- 9. old code on the new schema, new code on the old schema ------------------------------------------------------------------------------------------
{
  const old = world({staged: false, isolation: 'off'});
  assert.deepEqual(await U.readIsolation(old.env), {state: 'column_absent', revision: null}, 'an absent column is the genuine old schema: isolation off');
  const mode = await U.readMode(old.env); assert.equal(mode, 'enforce', 'the mode is never changed by an absent column');
  await request(old.env, DIARY, answer(DIARY, 403, CHALLENGE));
  assert.deepEqual(rows(old.file).map(x => x.scope), ['letterboxd']);
  assert.equal((await probe(old.env, DIARY))?.key, 'letterboxd', 'new code on the old schema still skips on the general row');
  // old code on the new schema: the legacy single-statement write and read of the general row keep working
  const fresh = world({isolation: 'on'});
  assert.deepEqual(await U.readIsolation(fresh.env), {state: 'on', revision: 1});
  const legacy = await U.writeCooldown(fresh.env, 'letterboxd', {reason: 'challenge', seconds: 60, retryAfter: null}, 'old', NOW);
  assert.equal(legacy, true); assert.equal((await U.readCooldown(fresh.env, 'letterboxd', NOW))?.reason, 'challenge');
  assert.equal(await U.readMode(fresh.env), 'enforce');
}

// ---- 10. the operator: switch, receipt, fold -----------------------------------------------------------------------------------------------------------
{
  const w = world({isolation: 'off'});
  const run = (cmd, params, now = NOW + 1000) => Op.execute(cmd, {binding: w.db, now, ctx: {track() {}}, params: {operatorSha256: Op.operatorSha256(), ...params}});
  const status = await Op.execute('status', {binding: w.db, now: NOW});
  assert.equal(status.isolation, 'off'); assert.equal(status.receipt.maxClassUntil, null);
  await assert.rejects(() => run('switch', {isolation: 'on', expectRevision: 1}), e => e.reason === 'evidence_report_required');
  await assert.rejects(() => run('switch', {isolation: 'on', expectRevision: 1, evidenceReport: 'no date here at all'}), e => e.reason === 'evidence_report_required');
  await assert.rejects(() => run('switch', {isolation: 'on', expectRevision: 9, evidenceReport: 'https://example.invalid/report-2026-12-20'}), e => e.reason === 'revision_moved');
  const on = await run('switch', {isolation: 'on', expectRevision: 1, evidenceReport: 'https://example.invalid/report-2026-12-20'});
  assert.equal(on.writeState, 'committed'); assert.deepEqual(iso(w.file), {mode: 'enforce', revision: 2, resource_isolation: 'on'});
  await assert.rejects(() => run('switch', {isolation: 'on', expectRevision: 2, evidenceReport: 'https://example.invalid/report-2026-12-20'}), e => e.reason === 'already_set');
  await assert.rejects(() => run('fold', {expectRevision: 2}), e => e.reason === 'isolation_not_off');
  await request(w.env, DIARY, answer(DIARY, 403, CHALLENGE));
  assert.equal(rows(w.file)[0].scope, 'letterboxd:diary');
  const off = await run('switch', {isolation: 'off', expectRevision: 2});
  assert.equal(off.after.receipt.revision, 3); assert.equal(off.after.receipt.maxClassUntil, new Date(NOW + 900000).toISOString()); assert.equal(off.after.receipt.provenance.key, 'letterboxd:diary');
  await assert.rejects(() => run('fold', {expectRevision: 2}), e => e.reason === 'revision_moved', 'a stale receipt cannot fold');
  const folded = await run('fold', {expectRevision: 3});
  assert.equal(folded.writeState, 'committed');
  assert.deepEqual(rows(w.file).map(x => [x.scope, x.until_at]), [['letterboxd', NOW + 900000], ['letterboxd:diary', NOW + 900000]], 'general = MAX(general, latest class), the class row untouched');
  assert.equal(iso(w.file).revision, 3, 'the fold does not move the control row');
  // a re-enable or a mode change invalidates the receipt (revision moves)
  await run('switch', {isolation: 'on', expectRevision: 3, evidenceReport: 'https://example.invalid/report-2026-12-21'});
  await assert.rejects(() => run('fold', {expectRevision: 3}), e => e.reason === 'isolation_not_off', 'a re-enable invalidates the receipt');
  // the argument forms
  const A = (...a) => ['node', 'x', ...a], SHA = Op.operatorSha256();
  assert.deepEqual(Op.parseArgs(A('--switch', '--target', 'iptv', '--confirm', 'set', '--isolation', 'off', '--expect-revision', '3', '--operator-sha256', SHA)).params, {expectRevision: 3, operatorSha256: SHA, isolation: 'off', evidenceReport: null});
  assert.throws(() => Op.parseArgs(A('--switch', '--target', 'iptv', '--confirm', 'set', '--isolation', 'on', '--expect-revision', '3', '--operator-sha256', SHA)), e => e.reason === 'usage', 'on needs the evidence report');
  assert.throws(() => Op.parseArgs(A('--fold', '--target', 'iptv', '--confirm', 'set', '--isolation', 'off', '--expect-revision', '3', '--operator-sha256', SHA)), e => e.reason === 'usage');
  assert.throws(() => Op.parseArgs(A('--set', '--target', 'iptv', '--confirm', 'set', '--mode', 'off', '--isolation', 'off', '--expect-revision', '3', '--operator-sha256', SHA)), e => e.reason === 'usage');
}
{ // class rows are legitimate keys for the mode operator; an unknown key is still an anomaly
  const w = world({isolation: 'off', rows: `INSERT INTO upstream_cooldown VALUES ('letterboxd:diary', ${NOW + 500000}, 'challenge', NULL, 'diary', ${NOW})`});
  const status = await Op.execute('status', {binding: w.db, now: NOW});
  assert.equal(status.decisions.off, 'apply'); assert.equal(status.receipt.provenance.key, 'letterboxd:diary');
}

// ---- 11. the evidence report: observed / contrary / unknown --------------------------------------------------------------------------------------------
{
  const window = {from: '2026-12-10T00:00:00Z', to: '2026-12-11T00:00:00Z'};
  const expected = Report.expectedSlots(Date.parse(window.from), Date.parse(window.to));
  assert.deepEqual(expected.map(e => e.slotKey), ['2026-12-10T0430', '2026-12-10T1030', '2026-12-10T1630', '2026-12-10T2230'], 'cadence in Madrid time');
  const diary = {outcome: 'blocked', reason: 'challenge_page_1'};
  const healthy = {outcome: 'finished', reason: ''};
  const genuine = {outcome: 'no_change', reason: ''};
  const modes = [{mode: 'observe', from: '2026-12-01T00:00:00Z'}];
  // a complete export: slot 0 and 2 are Diary challenges with a genuine Watchlist (receipt present), slots 1 and 3 are healthy
  const full = (over = {}) => ({window, source: {description: 'L0 slot export', exportedAt: '2026-12-16T10:00:00Z'}, modeHistory: modes,
    rows: expected.map((e, i) => ({slotKey: e.slotKey, dueAt: e.dueAt, ratings: i % 2 === 0 ? diary : healthy, watchlist: genuine, receipt: {slotKey: e.slotKey, eventOutcome: 'no_change', successAt: new Date(Date.parse(e.dueAt) + 60000).toISOString()}, evidence: {plainHeaderChallenge: true, effectiveClass: 'letterboxd:diary', retryAfter: false}})), ...over});
  const supports = Report.evaluate(full());
  assert.equal(supports.status, 'supports'); assert.equal(supports.e1.divergentSlots, 2); assert.equal(supports.coverageComplete, true); assert.equal(supports.activation, false);
  assert.equal(supports.slots[0].actual, 'unknown', 'without the cooldown fact the actual side is reported unknown'); assert.equal(supports.slots[0].hypothetical, 'diary_class_row');
  assert.match(Report.markdown(supports), /Activation: false/);
  // every gap is `insufficient`, never `supports`
  const insufficient = (label, input, reason) => { const r = Report.evaluate(input); assert.equal(r.status, 'insufficient', label); assert.ok(r.reasons.includes(reason), label + ': ' + r.reasons); assert.equal(r.coverageComplete, false, label); };
  insufficient('truncated export', full({rows: full().rows.slice(0, 3)}), 'missing_expected_slots');
  insufficient('missing slot hides nothing', full({rows: full().rows.filter((_, i) => i !== 1)}), 'missing_expected_slots');
  insufficient('duplicate slot key', full({rows: [...full().rows, full().rows[0]]}), 'duplicate_slot_key');
  insufficient('malformed row', full({rows: [...full().rows, {slotKey: 'x', dueAt: 'nope'}]}), 'malformed_row');
  insufficient('row outside cadence', full({rows: [...full().rows, {...full().rows[0], slotKey: '2026-12-10T1100'}]}), 'row_outside_the_expected_cadence_or_window');
  insufficient('wrong due time', full({rows: full().rows.map((r, i) => i === 0 ? {...r, dueAt: '2026-12-10T03:31:00Z'} : r)}), 'slot_due_time_mismatch');
  insufficient('no mode history', full({modeHistory: undefined}), 'mode_history_missing_or_does_not_cover_the_window');
  insufficient('mode history starts inside the window', full({modeHistory: [{mode: 'observe', from: '2026-12-10T05:00:00Z'}]}), 'mode_history_missing_or_does_not_cover_the_window');
  insufficient('no source', full({source: undefined}), 'source_or_export_time_missing');
  insufficient('no window', full({window: undefined}), 'window_missing_or_invalid');
  insufficient('bare array', full().rows, 'input_is_not_an_object_with_window_and_rows');
  // E1 is derived from the mode history: all slots in `enforce` => no pre-enforcement divergence
  const enforced = Report.evaluate(full({modeHistory: [{mode: 'enforce', from: '2026-12-01T00:00:00Z'}]}));
  assert.equal(enforced.status, 'insufficient'); assert.ok(enforced.reasons.includes('e1_unreachable_option_b_stays_inert'));
  // genuine outcome without a receipt (or with a contrary reason) is unknown, never observed
  const noReceipt = Report.evaluate(full({rows: full().rows.map(({receipt, ...r}) => r)}));
  assert.equal(noReceipt.status, 'insufficient'); assert.equal(noReceipt.e2.unknown, 4);
  const inconsistent = Report.evaluate(full({rows: full().rows.map(r => ({...r, watchlist: {outcome: 'committed', reason: 'http_429'}}))}));
  assert.equal(inconsistent.e2.observed, 0);
  // Controller delta HOLD P1.4a: an expected row with a missing/unfinished/unrecognised Diary outcome is an explicit unknown slot and keeps coverage incomplete
  for (const [label, ratings] of [['missing ratings', {}], ['blocked without a reason', {outcome: 'blocked', reason: ''}], ['unfinished', {outcome: 'running', reason: ''}], ['unknown outcome', {outcome: 'weird', reason: 'x'}]]) {
    const r = Report.evaluate(full({rows: full().rows.map((row, i) => i === 1 ? {...row, ratings} : row)}));
    assert.notEqual(r.status, 'supports', label); assert.equal(r.coverageComplete, false, label); assert.equal(r.e2.unknown, 1, label);
  }
  insufficient('conflicting mode history', full({modeHistory: [{mode: 'observe', from: '2026-12-01T00:00:00Z'}, {mode: 'enforce', from: '2026-12-01T00:00:00Z'}]}), 'mode_history_conflict');
  insufficient('export before the window end', full({source: {description: 'L0', exportedAt: '2026-12-10T12:00:00Z'}}), 'export_precedes_window_end');
  // Controller delta review P1.4b: skipped/interrupted/deferred/missing phases cannot establish coverage, whatever other valid E1 rows say
  for (const [label, patch] of [
    ['skipped Diary with an empty Watchlist and no receipt', {ratings: {outcome: 'skipped', reason: 'upstream_cooldown'}, watchlist: {}, receipt: undefined}],
    ['interrupted Diary', {ratings: {outcome: 'interrupted', reason: 'lease_lost'}}],
    ['deferred Diary', {ratings: {outcome: 'deferred', reason: 'challenge'}}],
    ['rate-limited Diary by a cooldown skip', {ratings: {outcome: 'rate_limited', reason: 'upstream_cooldown'}}],
    ['healthy Diary with a missing Watchlist phase', {watchlist: {}, receipt: undefined}],
    ['healthy Diary with a skipped Watchlist', {watchlist: {outcome: 'rate_limited', reason: 'upstream_cooldown'}}],
    ['healthy Diary with rate_limited and no reason', {watchlist: {outcome: 'rate_limited', reason: ''}, receipt: undefined}],
    ['healthy Diary with an interrupted Watchlist and a stale http_429', {watchlist: {outcome: 'interrupted', reason: 'http_429'}, receipt: undefined}],
    ['healthy Diary with a missing Watchlist outcome and a stale http_429', {watchlist: {outcome: '', reason: 'http_429'}, receipt: undefined}],
    ['healthy Diary with an unpaired blocked/challenge', {watchlist: {outcome: 'blocked', reason: 'challenge'}, receipt: undefined}],
    ['healthy Diary with an interrupted Watchlist', {watchlist: {outcome: 'interrupted', reason: ''}}]]) {
    const r = Report.evaluate(full({rows: full().rows.map((row, i) => i === 1 ? {...row, ...patch} : row)}));
    assert.equal(r.coverageComplete, false, label); assert.notEqual(r.status, 'supports', label); assert.equal(r.e2.unknown, 1, label);
    assert.equal(r.e1.divergentSlots, 2, label + ': the other valid E1 rows stay counted but cannot make the window complete');
  }
  // the closed contrary pairs are real positive controls (also for a healthy Diary: known, not applicable)
  for (const pair of [{outcome: 'rate_limited', reason: 'http_429'}, {outcome: 'unavailable', reason: 'challenge'}, {outcome: 'unavailable', reason: 'http_403'}]) {
    const r = Report.evaluate(full({rows: full().rows.map((row, i) => i === 1 ? {...row, watchlist: pair, receipt: undefined} : row)}));
    assert.equal(r.status, 'supports', pair.reason); assert.equal(r.coverageComplete, true);
    const c = Report.evaluate(full({rows: full().rows.map((row, i) => i === 2 ? {...row, watchlist: pair, receipt: undefined} : row)}));
    assert.equal(c.status, 'contrary', pair.outcome + '/' + pair.reason + ' on a Diary challenge slot');
  }
  // a documented completed non-challenge slot is not applicable, not unknown
  const na = Report.evaluate(full({rows: full().rows.map((row, i) => i === 1 ? {...row, ratings: {outcome: 'blocked', reason: 'http_403'}, watchlist: {outcome: 'rate_limited', reason: 'http_429'}, receipt: undefined} : row)}));
  assert.equal(na.status, 'supports'); assert.equal(na.coverageComplete, true);
  // the receipt is bound to ITS slot: another slot's success, a time after the next due, or one after the export is not a receipt
  for (const [label, receipt] of [['another slot key', {slotKey: '2026-12-10T2230', eventOutcome: 'no_change', successAt: '2026-12-10T03:31:00Z'}], ['after the next slot due', {slotKey: '2026-12-10T0430', eventOutcome: 'no_change', successAt: '2026-12-10T21:31:00Z'}], ['after the export', {slotKey: '2026-12-10T0430', eventOutcome: 'no_change', successAt: '2026-12-17T03:31:00Z'}]]) {
    const r = Report.evaluate(full({rows: full().rows.map((row, i) => i === 0 ? {...row, receipt} : row)}));
    assert.equal(r.coverageComplete, false, label); assert.notEqual(r.status, 'supports', label);
  }
  // a phase timestamp alone is not a receipt; a wrong event outcome or a non-empty reason is not a genuine commit/no-change
  for (const [label, receipt] of [['event outcome mismatch', {eventOutcome: 'committed', successAt: '2026-12-10T05:00:00Z'}], ['success before the due time', {eventOutcome: 'no_change', successAt: '2026-12-01T00:00:00Z'}], ['commit without a snapshot', {eventOutcome: 'committed', successAt: '2026-12-11T00:00:00Z'}]]) {
    const r = Report.evaluate(full({rows: full().rows.map(row => ({...row, receipt, watchlist: label === 'commit without a snapshot' ? {outcome: 'committed', reason: ''} : row.watchlist}))}));
    assert.equal(r.e2.observed, 0, label); assert.notEqual(r.status, 'supports', label);
  }
  // the hypothetical class is derived from the decision-5 facts, never from the slot reason alone
  for (const [label, evidence, expectation] of [['no facts', undefined, 'unknown'], ['combined 429/Retry-After', {plainHeaderChallenge: true, effectiveClass: 'letterboxd:diary', retryAfter: true}, 'general_row'], ['body-only', {plainHeaderChallenge: false, effectiveClass: 'letterboxd:diary', retryAfter: false}, 'general_row'], ['redirected', {plainHeaderChallenge: true, effectiveClass: 'general', retryAfter: false}, 'general_row']]) {
    const r = Report.evaluate(full({rows: full().rows.map(row => ({...row, evidence}))}));
    assert.equal(r.slots[0].hypothetical, expectation, label); assert.notEqual(r.status, 'supports', label + ': E1 needs the established class');
  }
  // unknown (a cooldown skip) is never the absence of contrary evidence; a real contrary slot revokes
  const skipped = Report.evaluate(full({rows: full().rows.map((r, i) => i === 2 ? {...r, watchlist: {outcome: 'rate_limited', reason: 'upstream_cooldown'}} : r)}));
  assert.equal(skipped.status, 'insufficient'); assert.equal(skipped.e2.unknown, 1);
  const contrary = Report.evaluate(full({rows: full().rows.map((r, i) => i === 2 ? {...r, watchlist: {outcome: 'rate_limited', reason: 'http_429'}} : r)}));
  assert.equal(contrary.status, 'contrary');
  // actual facts are carried next to the hypothetical classification
  const actual = Report.evaluate(full({rows: full().rows.map((r, i) => i === 0 ? {...r, actual: {scope: 'letterboxd', reason: 'challenge', setBy: 'diary', untilAt: 'x'}} : r)}));
  assert.equal(actual.slots[0].actual.scope, 'letterboxd');
  const none = Report.evaluate({window, source: {description: 'd', exportedAt: '2026-12-16T10:00:00Z'}, modeHistory: modes, rows: expected.map(e => ({slotKey: e.slotKey, dueAt: e.dueAt, ratings: healthy, watchlist: genuine, receipt: {slotKey: e.slotKey, eventOutcome: 'no_change', successAt: new Date(Date.parse(e.dueAt) + 60000).toISOString()}}))});
  assert.equal(none.status, 'no_evidence');
}

// ---- 12. telemetry: `resourceClass` distinct from the traffic HTTP class ---------------------------------------------------------------------------------
{
  const lines = []; const log = console.log; console.log = l => lines.push(String(l));
  try {
    const w = world({isolation: 'on'});
    await request(w.env, DIARY, answer(DIARY, 403, CHALLENGE), 'diary');
    await probe(w.env, DIARY);
  } finally {console.log = log;}
  const events = lines.filter(l => l.includes('"upstream_cooldown"')).map(l => JSON.parse(l));
  assert.ok(events.some(e => e.decision === 'written' && e.resourceClass === 'letterboxd:diary'), 'the class write is reported with resourceClass');
  assert.ok(events.some(e => e.decision === 'skipped' && e.resourceClass === 'letterboxd:diary'), 'the class skip is reported with resourceClass');
  assert.equal(events.every(e => e.class === undefined), true, 'the traffic `class` field is not reused');
}

// ---- 13. review round 1 (Controller HOLD) --------------------------------------------------------------------------------------------------------------
const CLASSROW = until => `INSERT INTO upstream_cooldown VALUES ('letterboxd:diary', ${until}, 'challenge', NULL, 'diary-old', ${NOW})`;
{ // P1.1 ABA: a coordinator of authorization revision N cannot write a class row after off -> on at N+2
  let flip = null;
  const w = world({isolation: 'on', onBatch: () => flip && flip()});
  flip = () => {flip = null; sql(w.file, "UPDATE upstream_coordination SET resource_isolation='off', revision=revision+1"); sql(w.file, "UPDATE upstream_coordination SET resource_isolation='on', revision=revision+1");};
  await request(w.env, DIARY, answer(DIARY, 403, CHALLENGE));
  assert.deepEqual(iso(w.file), {mode: 'enforce', revision: 3, resource_isolation: 'on'});
  assert.deepEqual(rows(w.file).map(x => x.scope), ['letterboxd'], 'stale on/off/on: the old authorization wrote the general row, not a class row');
  // a coordinator that reads AFTER the new authorization belongs to it and may write the class row
  const w2 = world({isolation: 'on'}); sql(w2.file, "UPDATE upstream_coordination SET resource_isolation='off', revision=revision+1"); sql(w2.file, "UPDATE upstream_coordination SET resource_isolation='on', revision=revision+1");
  await request(w2.env, DIARY, answer(DIARY, 403, CHALLENGE));
  assert.deepEqual(rows(w2.file).map(x => x.scope), ['letterboxd:diary'], 'a fresh read of the new authorization may write a class row');
}
{ // P1.1 mode cycles never restore isolation; the fold and the receipt are enforce-only
  const w = world({isolation: 'on'});
  const run = (cmd, params, now = NOW + 1000) => Op.execute(cmd, {binding: w.db, now, ctx: {track() {}}, params: {operatorSha256: Op.operatorSha256(), ...params}});
  let rev = 1;
  for (const to of ['off', 'observe', 'enforce']) {await run('set', {mode: to, expectRevision: rev}); rev++; assert.equal(iso(w.file).resource_isolation, 'off', 'mode transition to ' + to + ' leaves the switch off');}
  assert.equal(iso(w.file).revision, 4);
  await assert.rejects(() => run('switch', {isolation: 'on', expectRevision: 4}), e => e.reason === 'evidence_report_required', 'isolation returns only through the switch operation with a report');
  // fold: not allowed outside enforce, and the SQL itself asserts enforce
  sql(w.file, `${CLASSROW(NOW + 500000)}`);
  const foldSql = Op.foldWriteSql({rowRevision: 4}, NOW); assert.match(foldSql, /mode = 'enforce' AND resource_isolation = 'off' AND revision = 4/);
  await run('set', {mode: 'off', expectRevision: 4});
  await assert.rejects(() => run('fold', {expectRevision: 5}), e => e.reason === 'mode_not_enforce');
  const status = await Op.execute('status', {binding: w.db, now: NOW}); assert.equal(status.receipt.valid, false); assert.equal(status.isolationDecisions.fold, 'mode_not_enforce');
}

{ // P1.2 conservative classification, with a PREEXISTING active Diary class row
  const WWW = 'https://www.letterboxd.com/demo-user/diary/';
  const cases = [
    ['letterboxd.com -> www.letterboxd.com', () => answer(DIARY, 403, CHALLENGE, {finalUrl: WWW, redirected: false})],
    ['a followed redirect to the same class', () => answer(DIARY, 403, CHALLENGE, {finalUrl: DIARY2, redirected: true})],
    ['an unknown redirect state', () => { const a = answer(DIARY, 403, CHALLENGE); delete a.redirected; return a; }],
    ['a body-only challenge on a 200 Diary page', () => answer(DIARY, 200, {}, {body: '<title>Just a moment...</title> cf-chl'})],
    ['a redirect to another class', () => answer(DIARY, 403, CHALLENGE, {finalUrl: WATCH, redirected: true})],
    ['a redirect to /cdn-cgi/', () => answer(DIARY, 403, CHALLENGE, {finalUrl: 'https://letterboxd.com/cdn-cgi/challenge-platform/x', redirected: true})]
  ];
  for (const [name, make] of cases) {
    // A Diary request sent BEFORE a class row existed (it is inserted while the request is in flight); its answer must not write a class row and, while that row is active, must revoke.
    const w = world({isolation: 'on'});
    const c = U.createCoordinator(w.env, {caller: 'cls', now: () => NOW, traffic: false});
    const r = make();
    await c.guard(async () => {sql(w.file, CLASSROW(NOW + 800000)); return r;})(DIARY, {});
    const first = await c.after('letterboxd', {status: r.status, headers: r.headers, html: ''});
    if (!first) await c.after('letterboxd', {status: r.status, headers: r.headers, html: '<title>Just a moment...</title> cf-chl'});
    const classRows = rows(w.file).filter(x => x.scope === 'letterboxd:diary');
    assert.deepEqual(classRows.map(x => x.set_by), ['diary-old'], name + ': no new class row, the preexisting one is untouched');
    assert.equal(rows(w.file).find(x => x.scope === 'letterboxd').until_at, NOW + 900000, name + ': a general write folded with the class deadline');
    // A body-only signal on the same Diary page is a general write (never a class row) but the same resource, so it is not an escalation; every other case has an effective class other than the Diary.
    assert.equal(iso(w.file).resource_isolation, /body-only/.test(name) ? 'on' : 'off', name + (/body-only/.test(name) ? ': general write, same Diary resource, no revocation' : ': the EFFECTIVE class is not the Diary, so the switch is revoked'));
  }
  // the same Diary page on the same host, answered with a header challenge, IS the class write (control)
  const ok = world({isolation: 'on'});
  await request(ok.env, DIARY, answer(DIARY, 403, CHALLENGE, {finalUrl: DIARY, redirected: false}));
  assert.deepEqual(rows(ok.file).map(x => x.scope), ['letterboxd:diary']);
  // ADR 0275 decision 7: the profile feed writes like a Diary page: the class row with isolation on, the general row otherwise or for any other signal.
  const FEED = 'https://letterboxd.com/demo-user/rss/';
  for (const [name, isolation, status, headers, scope] of [['challenge, isolation on', 'on', 403, CHALLENGE, 'letterboxd:diary'], ['challenge, isolation off', 'off', 403, CHALLENGE, 'letterboxd'], ['plain 403', 'on', 403, {}, 'letterboxd'], ['429', 'on', 429, {}, 'letterboxd']]) {
    const w = world({isolation});
    await request(w.env, FEED, answer(FEED, status, headers, {finalUrl: FEED, redirected: false}));
    assert.deepEqual(rows(w.file).map(x => x.scope), [scope], 'feed ' + name);
  }
  const wwwOk = world({isolation: 'on'});
  await request(wwwOk.env, WWW, answer(WWW, 403, CHALLENGE, {finalUrl: WWW, redirected: false}));
  assert.deepEqual(rows(wwwOk.file).map(x => x.scope), ['letterboxd:diary'], 'both known hosts classify when request and final URL agree');
}
{ // P1.3 provenance: the longest deadline keeps ITS reason, Retry-After and writer
  const w = world({isolation: 'on', rows: `INSERT INTO upstream_cooldown VALUES ('letterboxd:diary', ${NOW + 900000}, 'challenge', 777, 'diary-old', ${NOW})`});
  await request(w.env, WATCH, answer(WATCH, 429, {'retry-after': '60'}), 'watchlist-new');
  const g = rows(w.file).find(x => x.scope === 'letterboxd');
  assert.deepEqual([g.until_at, g.reason, g.retry_after_s, g.set_by], [NOW + 900000, 'challenge', 777, 'diary-old'], 'the class row is the longest deadline, so its provenance is kept');
  assert.equal(iso(w.file).resource_isolation, 'off');
  const w2 = world({isolation: 'on', rows: `INSERT INTO upstream_cooldown VALUES ('letterboxd:diary', ${NOW + 100000}, 'challenge', NULL, 'diary-old', ${NOW})`});
  await request(w2.env, WATCH, answer(WATCH, 429, {'retry-after': '600'}), 'watchlist-new');
  const g2 = rows(w2.file).find(x => x.scope === 'letterboxd');
  assert.deepEqual([g2.until_at, g2.reason, g2.retry_after_s, g2.set_by], [NOW + 600000, 'rate_limited', 600, 'watchlist-new'], 'the new signal wins when its deadline is the longest');
}
{ // P1.3 an injected batch failure on the SIBLING path with a longer active class deadline
  const lines = []; const log = console.log; console.log = l => lines.push(String(l));
  let c, w;
  try {
    w = world({isolation: 'on', rows: `INSERT INTO upstream_cooldown VALUES ('letterboxd:diary', ${NOW + 900000}, 'challenge', 777, 'diary-old', ${NOW})`});
    const flaky = {prepare: s => w.db.prepare(s), batch: async () => {throw new Error('D1_ERROR: boom');}};
    c = U.createCoordinator({DB: flaky}, {caller: 'sibling', now: () => NOW, traffic: false});
    const r = answer(WATCH, 429, {'retry-after': '60'});
    await c.guard(async () => r)(WATCH, {});
    await c.after('letterboxd', {status: 429, headers: r.headers, html: ''});
  } finally {console.log = log;}
  const g = rows(w.file).find(x => x.scope === 'letterboxd');
  assert.deepEqual([g.until_at, g.reason, g.set_by], [NOW + 900000, 'challenge', 'diary-old'], 'the safe fallback still keeps the maximum and its provenance');
  assert.equal(iso(w.file).resource_isolation, 'on', 'a general-only fallback is NOT a durable revocation');
  assert.deepEqual([c.snapshot().written, c.snapshot().writeFailed, c.snapshot().fallbackWritten], [0, 1, 1]);
  const events = lines.filter(l => l.includes('"upstream_cooldown"')).map(l => JSON.parse(l));
  assert.ok(events.some(e => e.decision === 'write_failed' && e.revocation === 'unconfirmed'), 'the failed atomic escalation is reported with an unconfirmed revocation');
  assert.ok(events.some(e => e.decision === 'fallback_written' && e.fallback === 'fold'));
  const dead = {prepare: () => ({bind: () => ({run: async () => {throw new Error('down');}}), run: async () => {throw new Error('down');}}), batch: async () => {throw new Error('down');}};
  const out = await U.writeLetterboxd({DB: dead}, {reason: 'rate_limited', seconds: 60, retryAfter: 60}, 'x', NOW, {revoke: true, isolation: {state: 'on', revision: 1}});
  assert.deepEqual([out.ok, out.revocation], [false, 'unconfirmed'], 'no promised write under an outage');
}
{ // P1.3 a FAILED isolation read on the migrated schema is uncertainty, not the old schema: the revocation is still part of the batch
  const w = world({isolation: 'on', rows: CLASSROW(NOW + 800000)});
  const flakyRead = {prepare: s => /resource_isolation, revision FROM upstream_coordination/.test(s) ? {first: async () => {throw new Error('D1_ERROR: network');}} : w.db.prepare(s), batch: b => w.db.batch(b)};
  const c = U.createCoordinator({DB: flakyRead}, {caller: 'unsure', now: () => NOW, traffic: false});
  const r = answer(WATCH, 429, {'retry-after': '60'});
  await c.guard(async () => r)(WATCH, {}); await c.after('letterboxd', {status: 429, headers: r.headers, html: ''});
  assert.equal(iso(w.file).resource_isolation, 'off', 'revoked although the isolation read failed');
  const old = world({staged: false});
  await request(old.env, WATCH, answer(WATCH, 429, {'retry-after': '60'}));
  assert.equal(old.batches.at(-1).length, 1, 'a genuine old schema sends the general statement only');
}
// ---- 14. review round 2 (Controller delta HOLD) --------------------------------------------------------------------------------------------------------
{ // P1.2a a raw manual-redirect response (status 3xx, redirected=false, response.url equal to the ORIGINAL url, a Location header) never establishes its destination: general, and it revokes
  for (const status of [301, 302, 307, 308]) {
    const w = world({isolation: 'on'});
    await request(w.env, DIARY, answer(DIARY, status, {...CHALLENGE, location: 'https://letterboxd.com/demo-user/'}, {redirected: false}));
    assert.deepEqual(rows(w.file).map(x => x.scope), ['letterboxd'], status + ': a raw redirect with a header challenge writes the general row only');
  }
  const w = world({isolation: 'on', rows: CLASSROW(NOW + 800000)});
  await request(w.env, DIARY, answer(DIARY, 302, {location: '/x/', 'retry-after': '90'}, {redirected: false}));
  assert.equal(iso(w.file).resource_isolation, 'on', 'a raw redirect carries no signal by itself (no revocation without a cooldown signal)');
  const w3 = world({isolation: 'on', rows: CLASSROW(NOW + 800000)});
  await request(w3.env, WATCH, answer(WATCH, 302, {...CHALLENGE, location: '/login/'}, {redirected: false}));
  assert.equal(iso(w3.file).resource_isolation, 'off', 'escalation by an unresolved (raw redirect) signal with an active class row revokes');
}
{ // P1.3a the atomic batch AND the single fold both fail: exactly one fold attempt, no incoming-only substitute, the class deadline and the actual rows survive, revocation unconfirmed
  const w = world({isolation: 'on', rows: CLASSROW(NOW + 900000)});
  const before = rows(w.file), statements = [];
  const d = {prepare: s => ({bind: (...a) => ({text: s, args: a, run: async () => {statements.push('run:' + s.slice(0, 40)); throw new Error('D1_ERROR: down');}}), run: async () => {throw new Error('down');}}), batch: async b => {statements.push('batch:' + b.length); throw new Error('D1_ERROR: down');}};
  const out = await U.writeLetterboxd({DB: d}, {reason: 'rate_limited', seconds: 60, retryAfter: 60}, 'sib', NOW, {revoke: true, isolation: {state: 'on', revision: 1}});
  assert.deepEqual([out.ok, out.revocation, out.fallback], [false, 'unconfirmed', undefined]);
  assert.deepEqual(statements.map(x => x.split(':')[0]), ['batch', 'run'], 'one atomic batch, then exactly one general-only fold attempt: no incoming-only third write');
  assert.deepEqual(rows(w.file), before, 'the actual historical rows are untouched');
  assert.deepEqual(iso(w.file), {mode: 'enforce', revision: 1, resource_isolation: 'on'}, 'no durable revocation was made');
  const status = await Op.execute('status', {binding: w.db, now: NOW}); assert.equal(status.receipt.valid, false, 'the receipt does not exist while the switch is on');
}

// ---- Watchlist admission follow: a Diary-only class row must not skip the film-page read; a general row still does ----
{
  const probeAs = async (env, url, caller, extra = {}) => {
    try {await U.createCoordinator(env, {caller, now: () => NOW, traffic: false, ...extra}).guard(async () => answer(url, 200))(url, {}); return null;}
    catch (e) {if (e.code !== 'upstream_cooldown') throw e; return e;}
  };
  const diaryOnly = world({isolation: 'on', rows: `INSERT INTO upstream_cooldown VALUES ('letterboxd:diary', ${NOW + 900000}, 'challenge', NULL, 'diary', ${NOW})`});
  const admission = {letterboxdReadClass: 'letterboxd:watchlist'};
  assert.equal(U.classOfUrl(FILM), null, 'a film page stays general for classOfUrl');
  assert.equal(U.classOfUrl(BOXD), null, 'boxd.it stays general for classOfUrl');
  assert.equal(U.isWatchlistAdmissionFollowUrl(BOXD), true);
  assert.equal(U.isWatchlistAdmissionFollowUrl(FILM), true);
  assert.equal(U.isWatchlistAdmissionFollowUrl('https://letterboxd.com/demo-user/'), false, 'a member page is not an admission follow URL');
  assert.equal(await probeAs(diaryOnly.env, BOXD, 'letterboxd-identity:watchlist_admission'), null, 'a Diary-only cooldown does not skip the Watchlist admission follow of boxd.it');
  assert.equal(await probeAs(diaryOnly.env, FILM, 'letterboxd-identity:watchlist_admission'), null, 'nor the film page that follow lands on');
  assert.equal(await probeAs(diaryOnly.env, BOXD, 'other', admission), null, 'the explicit Watchlist read class is enough without the admission caller name');
  assert.equal((await probeAs(diaryOnly.env, 'https://letterboxd.com/demo-user/', 'letterboxd-identity:watchlist_admission'))?.key, 'letterboxd:diary', 'another general URL on the admission coordinator stays blocked by the Diary class row');
  assert.equal((await probeAs(diaryOnly.env, BOXD, 'letterboxd-identity:ratings_diary'))?.key, 'letterboxd:diary', 'a Diary challenge still blocks Diary identity reads');
  assert.equal((await probeAs(diaryOnly.env, FILM, 'catalog_enrichment'))?.key, 'letterboxd:diary', 'a Catalog film-page read stays blocked by the Diary class row');
  assert.equal((await probeAs(diaryOnly.env, DIARY, 'letterboxd-diary'))?.key, 'letterboxd:diary', 'a Diary challenge still blocks Diary page reads');
  assert.equal((await probeAs(diaryOnly.env, BOXD, 'probe'))?.key, 'letterboxd:diary', 'a general Letterboxd read stays blocked by the Diary class row');
  assert.equal(await probeAs(diaryOnly.env, WATCH, 'letterboxd-watchlist-scan'), null, 'Watchlist listing stays its own class');
  const general = world({isolation: 'on', rows: `INSERT INTO upstream_cooldown VALUES ('letterboxd', ${NOW + 900000}, 'challenge', NULL, 'general', ${NOW})`});
  assert.equal((await probeAs(general.env, BOXD, 'letterboxd-identity:watchlist_admission'))?.key, 'letterboxd', 'a general letterboxd cooldown still skips the Watchlist admission follow');
  assert.equal((await probeAs(general.env, FILM, 'letterboxd-identity:watchlist_admission'))?.key, 'letterboxd');
  const identity = fs.readFileSync('src/letterboxd-diary-identity.js', 'utf8');
  assert.match(identity, /route==='watchlist_admission'\?\{letterboxdReadClass:'letterboxd:watchlist'\}:\{\}/, 'Watchlist admission wires the Watchlist read class onto its identity coordinator');
  // writes stay URL-bound: a challenge on the admission film page is still a general signal
  const writeWorld = world({isolation: 'on'});
  const written = await request(writeWorld.env, FILM, answer(FILM, 403, CHALLENGE), 'letterboxd-identity:watchlist_admission');
  assert.equal(written.signal.reason, 'challenge');
  assert.deepEqual(rows(writeWorld.file).map(x => x.scope), ['letterboxd'], 'a film-page challenge writes the general row, never a Watchlist class row');
  // a film-page challenge while only the Diary class row is active still escalates to the general row
  const escalate = world({isolation: 'on', rows: `INSERT INTO upstream_cooldown VALUES ('letterboxd:diary', ${NOW + 800000}, 'challenge', NULL, 'diary', ${NOW})`});
  const escalated = await request(escalate.env, FILM, answer(FILM, 403, CHALLENGE), 'letterboxd-identity:watchlist_admission');
  assert.equal(escalated.skip, null, 'the admission film-page request is sent while only the Diary class row is active');
  assert.equal(rows(escalate.file).find(x => x.scope === 'letterboxd').until_at, NOW + 900000, 'the film-page challenge escalates to the general row');
  assert.equal(iso(escalate.file).resource_isolation, 'off', 'that escalation still revokes the switch');
}

console.log('upstream-cooldown-resource-class: ok');
