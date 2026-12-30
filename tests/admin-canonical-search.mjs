// AIR-936 (ADR 0243 slice S8): Admin Film search and detail over the shared canonical read contract, on the REAL migration chain and the REAL
// reader, detail route and read model over an opened Film/Person marker (offline scratch sqlite only, no production, R2 or network).
// The fixture (tests/support/admin-canonical-fixture.mjs) loads `src/admin/read.js` alone and replaces the snapshot loader by a counting stand-in,
// so the test proves that neither search nor the detail review overlay reads the snapshot (AIR-1027).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import {d1Standin} from './d1-standin.mjs';
import {Reader, root, sqlite, T, file, corpus, counters, rowStats, env, get, adminContext as context} from './support/admin-canonical-fixture.mjs';

// ---- search: every admitted Film, one contract with Main, no snapshot ---------------------------------------------------------------------------------------------------------
{
  const answer = await get('/api/admin/film-search?q=' + encodeURIComponent('нигде'));
  assert.equal(answer.status, 200);
  assert.equal(answer.body.contract, 'film-search/1', 'the reader contract passes through unchanged');
  assert.deepEqual(answer.body.items.map(item => item.filmId), ['film:n1'], 'a Film with no membership, no show and no rating is found by its canonical title');
  assert.equal(answer.body.items[0].inWatchlist, false);
  // Both routes inject the availability domain (AIR-856), so the capability tables match.
  const main = await Reader.filmSearchResponse(env, {q: 'нигде'}, {availability: () => assert.fail('a basic request reads no availability')});
  const {work: adminWork, ...adminBody} = answer.body, {work: mainWork, ...mainBody} = main.body;
  assert.deepEqual(adminBody, mainBody, 'Admin and Main answer one request with the same body (the per-request work accounting aside)');
  assert.equal(adminWork.plan, mainWork.plan);
  const alias = await get('/api/admin/film-search?q=' + encodeURIComponent('nowhere alias'));
  assert.deepEqual(alias.body.items.map(item => item.filmId), ['film:n1'], 'an alias finds the same Film');
  assert.equal(alias.body.items[0].matched.kind, 'alias');
  const original = await get('/api/admin/film-search?q=' + encodeURIComponent('nowhere original'));
  assert.deepEqual(original.body.items.map(item => item.filmId), ['film:n1'], 'the original title finds the same Film');
  assert.equal(counters.snapshot, 0, 'free-text search never reads the snapshot');
}
{
  const byTmdb = await get('/api/admin/film-search?q=tmdb_5150');
  assert.equal(byTmdb.status, 200);
  assert.equal(byTmdb.body.items[0].verdict, 'found', 'an id query answers the typed identity verdict');
  assert.equal(byTmdb.body.items[0].film.filmId, 'film:n1');
  const contested = await get('/api/admin/film-search?q=tmdb_777');
  assert.notEqual(contested.body.items[0].verdict, 'found');
  assert.match(contested.body.items[0].verdict, /^(conflict|unverified)$/, 'a contested id is a typed owner-visible verdict, not an empty list');
  const text = JSON.stringify(contested.body);
  assert.equal(/film:k1|film:k2/.test(text), false, 'no competing Film id is exposed');
  const absent = await get('/api/admin/film-search?q=tmdb_424242');
  assert.equal(absent.body.items[0].verdict, 'absent');
  assert.equal(counters.snapshot, 0, 'id lookup never reads the snapshot');
}
// browse (no query), alphabetical, keyset cursor to exhaustion with no duplicate and no skipped Film
{
  const seen = [];
  let cursor = null, pages = 0;
  do {
    const answer = await get('/api/admin/film-search?limit=7' + (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''));
    assert.equal(answer.status, 200);
    for (const item of answer.body.items) seen.push(item.filmId);
    cursor = answer.body.next || null;
    pages += 1;
    assert.ok(pages < 20, 'the traversal ends');
  } while (cursor);
  assert.equal(new Set(seen).size, seen.length, 'no duplicate across pages');
  assert.deepEqual([...seen].sort(), corpus.map(item => item.id).sort(), 'browse reaches every admitted Film, members and non-members alike');
  assert.equal(counters.snapshot, 0);
}
// typed refusals and faults: never an empty list, never a snapshot fallback
{
  assert.equal((await get('/api/admin/film-search?q=x&unknown=1')).status, 200, 'the shared reader ignores unknown parameters');
  assert.equal((await get('/api/admin/film-search?limit=999')).status, 400);
  assert.equal((await get('/api/admin/film-search?q=heat&cursor=not-a-cursor')).status >= 400, true);
  const unavailable = await get('/api/admin/film-search?q=heat&sort=year');
  assert.equal(unavailable.status, 200);
  assert.deepEqual(unavailable.body.items, [], 'a domain capability that is not available is typed, not broadened');
  assert.equal(unavailable.body.unavailable[0].capability, 'unavailable');
  const heldFile = path.join(root, 'held.sqlite');
  fs.copyFileSync(file, heldFile);
  sqlite(heldFile, "UPDATE film_person_authority SET cutover='held',generation=3 WHERE id=1;");
  const heldEnv = {DB: d1Standin(heldFile), BUCKET: env.BUCKET};
  const getHeld = async pathAndQuery => {
    const url = new URL('https://example.test' + pathAndQuery);
    const response = await vm.runInContext('adminReadRoute', context)(new Request(url), heldEnv, url);
    return {status: response.status, body: await response.json()};
  };
  const held = await getHeld('/api/admin/film-search?q=heat');
  assert.equal(held.status, 503, 'a held authority is a typed 503');
  assert.equal(held.body.error.reason, 'film_person_held');
  const heldDetail = await getHeld('/api/admin/film-id/' + encodeURIComponent('film:n1'));
  assert.equal(heldDetail.status, 503, 'detail is typed unavailable under a held authority');
  assert.equal((await get('/api/admin/film-search?q=nowhere')).status, 200, 'the open marker keeps serving');
  assert.equal(counters.snapshot, 0, 'no fault falls back to the snapshot');
}

// AIR-997: in canonical Person authority the Admin detail forwards the read options, so it sends no uncapped credit read
{
  const personFile = path.join(root, 'canonical-person.sqlite');
  fs.copyFileSync(file, personFile);
  sqlite(personFile, "UPDATE canonical_person_authority SET mode='canonical',generation=generation+1 WHERE id=1;");
  const seen = [];
  const url = new URL('https://example.test/api/admin/film-id/' + encodeURIComponent('film:n1'));
  const response = await vm.runInContext('adminReadRoute', context)(new Request(url), {DB: d1Standin(personFile, {onQuery: async text => { seen.push(text); }}), BUCKET: env.BUCKET}, url);
  const body = await response.json();
  assert.deepEqual([response.status, body.verdict.sections.credits.state, body.verdict.sections.credits.authority], [200, 'resolved', 'canonical']);
  assert.deepEqual(body.aliases, [{kind: 'alias', value: 'Nowhere Alias'}]);
  assert.ok(seen.length > 0);
  assert.deepEqual(seen.filter(text => /FROM film_person_credit WHERE/.test(text)), [], 'no uncapped credit read');
}

// AIR-1302 / ADR 0305 decision 6: Admin opens a replaced movie id on the Film that replaced it, although it injects its own identity read.
{
  const replacedFile = path.join(root, 'replaced.sqlite');
  fs.copyFileSync(file, replacedFile);
  sqlite(replacedFile, "INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:n1','tmdb_dead','5149',0,0);");
  const url = new URL('https://example.test/api/admin/film-id/tmdb_5149');
  const response = await vm.runInContext('adminReadRoute', context)(new Request(url), {DB: d1Standin(replacedFile), BUCKET: env.BUCKET}, url);
  const body = await response.json();
  assert.deepEqual([response.status, body.verdict.verdict, body.verdict.filmId, body.review?.state], [200, 'found', 'film:n1', 'member']);
}

// ---- detail by film.id --------------------------------------------------------------------------------------------------------------------------------------------------------
{
  const outsider = await get('/api/admin/film-id/' + encodeURIComponent('film:n1'));
  assert.equal(outsider.status, 200);
  assert.equal(outsider.body.contract, 'admin-film-detail/1');
  assert.equal(outsider.body.verdict.verdict, 'found');
  assert.equal(outsider.body.verdict.filmId, 'film:n1');
  assert.equal(outsider.body.verdict.display.title.value, 'Нигде');
  assert.deepEqual(outsider.body.aliases, [{kind: 'alias', value: 'Nowhere Alias'}], 'aliases come from the canonical read');
  assert.equal(outsider.body.review.state, 'member', 'a Film outside the published programme is reviewed too (AIR-1122)');
  const member = await get('/api/admin/film-id/' + encodeURIComponent('film:m1'));
  assert.equal(member.body.review.state, 'member', 'a published Film carries its review overlay through its trusted claims');
  assert.equal(member.body.review.item.storedId, 'heatlid');
  assert.equal('pin' in member.body.review, false);
  const legacy = await get('/api/admin/film-id/tmdb_949');
  assert.equal(legacy.body.verdict.filmId, 'film:m1', 'a legacy TMDB spelling reaches the same Film');
  const named = await Reader.filmSearchResponse(env, {q: 'жара'}, {});
  assert.equal(named.body.items[0].filmId, member.body.verdict.filmId, 'search and detail name one Film');
  assert.equal(named.body.items[0].title.value, member.body.verdict.display.title.value, 'and one display title');
  const absent = await get('/api/admin/film-id/tmdb_424242');
  assert.equal(absent.status, 404);
  assert.equal(absent.body.verdict.verdict, 'absent');
  assert.equal('review' in absent.body, false);
  const contested = await get('/api/admin/film-id/tmdb_777');
  assert.equal(contested.status, 409);
  assert.equal(/film:k1|film:k2/.test(JSON.stringify(contested.body)), false, 'a conflict carries the reason code and no competing id');
  const invalid = await get('/api/admin/film-id/' + encodeURIComponent('not a typed id!'));
  assert.equal(invalid.status, 400);
  assert.equal((await get('/api/admin/film-id/a%2Fb')).status, 400, 'an encoded slash is outside the grammar');
  assert.equal((await get('/api/admin/film-id/')).status, 404);
  const unnamed = await get('/api/admin/film-id/' + encodeURIComponent('film:u1'));
  assert.equal(unnamed.body.verdict.display.state, 'title_missing', 'a missing title is typed, not invented');
}
// review overlay: the exact review subject is proven before any owner action is exposed. AIR-1027: it is a point read of the owning facts; the snapshot is never loaded.
{
  const detail = (segment, query = '') => get('/api/admin/film-id/' + segment + query);
  const encoded = encodeURIComponent('film:m1');
  const loaded = counters.snapshot;
  const member = (await detail(encoded)).body.review;
  assert.equal(member.state, 'member', 'one member of the published run maps to the Film');
  assert.equal('pin' in member, false, 'the review carries no pin');
  assert.equal(member.item.storedId, 'heatlid');
  assert.equal(member.item.id, 'film:heatlid', 'the command subject keeps the id of the stored key, as the stored reviews do');
  assert.equal((await detail('tmdb_949')).body.review.item.storedId, 'heatlid', 'a legacy TMDB spelling reaches the same review subject');
  assert.equal((await detail('heatlid')).body.review.item.storedId, 'heatlid', 'a bare Letterboxd id reaches the same review subject');
  sqlite(file, "INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:old','film:m1','" + T + "')");
  const redirected = await detail(encodeURIComponent('film:old'));
  assert.equal(redirected.body.verdict.verdict, 'redirected');
  assert.equal(redirected.body.review.item.storedId, 'heatlid', 'a redirected id reaches the survivor review subject');
  assert.equal((await detail(encoded, '?pin=garbage')).body.review.state, 'member', 'a pin of an older page is ignored');

  sqlite(file, "INSERT INTO published_epg_member (programme_run_id,kind,ordinal,film_id) VALUES ('run-1','programme',1,'tmdb_949')");
  assert.deepEqual((await detail(encoded)).body.review, {state: 'unavailable', reason: 'ambiguous_review_subject'}, 'two members never pick an action target');
  sqlite(file, "DELETE FROM published_epg_member WHERE film_id='tmdb_949'");

  // the member's stored key must still name the same Film
  const realResolver = context.FilmAggregateResolver;
  // the stub applies to the second resolution only: the first is the detail verdict's own
  const secondCall = replacement => { let calls = 0; return {...realResolver, resolveFilmIdentity: async (...args) => (++calls === 1 ? realResolver.resolveFilmIdentity(...args) : replacement(realResolver, args))}; };
  context.FilmAggregateResolver = secondCall(async () => ({verdict: 'found', filmId: 'film:other'}));
  assert.equal((await detail(encoded)).body.review.reason, 'review_identity_mismatch', 'a reassigned review record is refused');
  context.FilmAggregateResolver = secondCall(async () => ({verdict: 'conflict', reason: 'x'}));
  assert.equal((await detail(encoded)).body.review.reason, 'review_identity_mismatch', 'a record whose identity is no longer resolved is refused');
  context.FilmAggregateResolver = realResolver;

  // read-set coherence: a claim moves without any generation change after the detail read, after the subject resolution, and the generation moves before the record is read
  const move = () => sqlite(file, "UPDATE film_external_id SET conflicting=1 WHERE film_id='film:m1' AND scheme='tmdb'");
  const unmove = () => sqlite(file, "UPDATE film_external_id SET conflicting=0 WHERE film_id='film:m1' AND scheme='tmdb'");
  const expectWithdrawn = async (label, reasons) => {
    const answer = await detail(encoded);
    assert.equal(answer.body.verdict.verdict, 'found', label + ': the canonical verdict stays');
    assert.equal(answer.body.review.state, 'unavailable', label);
    assert.equal(reasons.includes(answer.body.review.reason), true, label + ': ' + answer.body.review.reason);
    assert.equal('item' in answer.body.review, false, label + ': no action record is exposed');
    assert.equal(JSON.stringify(answer.body).includes('titleReview'), false, label + ': no review action target');
  };
  const realReader = context.AdminLiveReader;
  const before = act => ({...realReader, readAdminLiveReview: async (...args) => { act(); return realReader.readAdminLiveReview(...args); }});
  const after = act => ({...realReader, readAdminLiveReview: async (...args) => { const found = await realReader.readAdminLiveReview(...args); act(); return found; }});
  context.AdminLiveReader = after(move);
  await expectWithdrawn('claim moved after the record was read', ['identity_moved', 'review_identity_mismatch', 'review_identity_unproven']);
  unmove();
  context.AdminLiveReader = realReader;
  context.FilmAggregateResolver = secondCall(async (real, args) => { const proof = await real.resolveFilmIdentity(...args); move(); return proof; });
  await expectWithdrawn('claim moved after the subject resolution', ['identity_moved']);
  unmove();
  context.FilmAggregateResolver = realResolver;
  context.AdminLiveReader = before(() => sqlite(file, "UPDATE film_person_authority SET cutover='held',generation=generation+1 WHERE id=1;UPDATE film_person_authority SET cutover='open',generation=generation+1 WHERE id=1;"));
  await expectWithdrawn('generation moved after the detail verdict', ['identity_moved', 'review_identity_unproven']);
  context.AdminLiveReader = realReader;
  const refused = await detail(encoded);
  assert.equal(refused.body.verdict.verdict, 'found', 'every refusal above left the canonical verdict visible');
  assert.equal('item' in refused.body.review, true, 'and the real resolver proves the record again');
  assert.equal(counters.snapshot, loaded, 'the review never loads the snapshot');
}
// owning facts that cannot answer leave the canonical verdict intact
{
  sqlite(file, "UPDATE published_epg_authority SET cutover='held' WHERE id=1");
  const degraded = await get('/api/admin/film-id/' + encodeURIComponent('film:m1'));
  assert.equal(degraded.status, 200);
  assert.equal(degraded.body.verdict.verdict, 'found');
  assert.equal(degraded.body.review.state, 'unavailable');
  sqlite(file, "UPDATE published_epg_authority SET cutover='open' WHERE id=1;UPDATE owner_review_authority SET mode='r2' WHERE id=1");
  const thrown = await get('/api/admin/film-id/' + encodeURIComponent('film:m1'));
  assert.equal(thrown.body.review.state, 'unavailable');
  assert.equal(thrown.body.verdict.verdict, 'found');
}

// ---- GET side effects, method and legacy routes ------------------------------------------------------------------------------------------------------------------------------
assert.ok(rowStats.read > 0, 'the database was read');
assert.equal(rowStats.written, 0, 'no route wrote a row (the marker toggles above bypass the stand-in)');
assert.equal((await get('/api/admin/film-search?q=x', 'POST')).status, 405);
{
  const source = fs.readFileSync('src/admin/read.js', 'utf8');
  const canonical = source.slice(source.indexOf('async function adminCanonicalSearch'), source.indexOf('async function adminReadRoute'));
  assert.equal(/\b(INSERT|UPDATE|DELETE|REPLACE)\b\s+(INTO|FROM|\w+\s+SET)|\.put\(|\.delete\(|\bfetch\(|waitUntil/.test(canonical), false, 'the canonical Admin routes contain no write and no external call');
  assert.equal(/adminLoadSnapshot/.test(source.slice(source.indexOf('async function adminCanonicalSearch'), source.indexOf('async function adminCanonicalReview'))), false, 'the search path never names the snapshot loader');
  assert.match(fs.readFileSync('src/worker.js', 'utf8'), /url\.pathname\.startsWith\('\/api\/admin\/'\)\)return await adminReadRoute\(request,env,url\)/, 'the same Access-protected dispatch serves the new routes');
}
console.log('admin-canonical-search: ok');
