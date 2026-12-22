// AIR-936 (ADR 0243 slice S8): Admin Film search and detail over the shared canonical read contract, on the REAL migration chain and the REAL
// reader, detail route and read model over an opened Film/Person marker (offline scratch sqlite only, no production, R2 or network).
// The fixture (tests/support/admin-canonical-fixture.mjs) loads `src/admin/read.js` alone and replaces the snapshot loader by a counting stand-in,
// so the test proves that search never reads the snapshot and that detail reads it only for the review overlay.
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
  const main = await Reader.filmSearchResponse(env, {q: 'нигде'}, {});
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

// ---- detail by film.id --------------------------------------------------------------------------------------------------------------------------------------------------------
{
  const outsider = await get('/api/admin/film-id/' + encodeURIComponent('film:n1'));
  assert.equal(outsider.status, 200);
  assert.equal(outsider.body.contract, 'admin-film-detail/1');
  assert.equal(outsider.body.verdict.verdict, 'found');
  assert.equal(outsider.body.verdict.filmId, 'film:n1');
  assert.equal(outsider.body.verdict.display.title.value, 'Нигде');
  assert.deepEqual(outsider.body.aliases, [{kind: 'alias', value: 'Nowhere Alias'}], 'aliases come from the canonical read');
  assert.equal(outsider.body.review.state, 'not_in_snapshot', 'a Film outside the published programme is accessible without a snapshot record');
  const member = await get('/api/admin/film-id/' + encodeURIComponent('film:m1'));
  assert.equal(member.body.review.state, 'member', 'a published Film carries its review overlay through its trusted claims');
  assert.equal(member.body.review.item.storedId, 'heatlid');
  assert.equal(typeof member.body.review.pin, 'string');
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
// review overlay: the exact review subject is proven before any owner action is exposed
{
  const pinOf = tuple => ['2', tuple.programmeRunId, tuple.generationEtag, tuple.programmeEtag, tuple.titlesVersion ?? '', tuple.peopleVersion ?? '', tuple.reviewsVersion ?? ''].map(encodeURIComponent).join('|');
  const detail = (segment, query = '') => get('/api/admin/film-id/' + segment + query);
  const original = context.__snapshot;
  const record = (storedId, externalIds) => ({id: 'film:' + storedId, storedId, preferred: 'x', originalTitle: 'x', aliases: [], externalIds});
  const lb = value => ({scheme: 'letterboxd', value, trusted: true, conflicting: false});
  const tm = (value, trusted = true) => ({scheme: 'tmdb', value, trusted, conflicting: false});
  const withRecords = (records, extra = {}) => { context.__snapshot = () => ({...original(), ...extra, records: {films: records}}); };
  const encoded = encodeURIComponent('film:m1');

  withRecords([record('heatlid', [lb('heatlid'), tm('949')])]);
  assert.equal((await detail(encoded)).body.review.state, 'member', 'one consistent, proven record is the review subject');
  assert.equal((await detail(encodeURIComponent('film:m1'))).body.review.item.storedId, 'heatlid');
  assert.equal((await detail('tmdb_949')).body.review.item.storedId, 'heatlid', 'a legacy TMDB spelling reaches the same review subject');
  assert.equal((await detail('heatlid')).body.review.item.storedId, 'heatlid', 'a bare Letterboxd id reaches the same review subject');
  sqlite(file, "INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:old','film:m1','" + T + "')");
  const redirected = await detail(encodeURIComponent('film:old'));
  assert.equal(redirected.body.verdict.verdict, 'redirected');
  assert.equal(redirected.body.review.item.storedId, 'heatlid', 'a redirected id reaches the survivor review subject');

  withRecords([record('heatlid', [lb('heatlid')]), record('tmdb_949', [tm('949')])]);
  assert.deepEqual((await detail(encoded)).body.review, {state: 'unavailable', reason: 'ambiguous_review_subject'}, 'two candidates never pick an action target');
  withRecords([record('heatlid', [lb('someone-else')])]);
  assert.equal((await detail(encoded)).body.review.reason, 'review_identity_mismatch', 'a record whose own Letterboxd id contradicts the claims is refused');
  withRecords([record('heatlid', [lb('heatlid'), tm('1234')])]);
  assert.equal((await detail(encoded)).body.review.reason, 'review_identity_mismatch', 'an inconsistent Letterboxd/TMDB pair is refused');
  withRecords([record('heatlid', [lb('heatlid'), tm('1234', false)])]);
  assert.equal((await detail(encoded)).body.review.state, 'member', 'an untrusted TMDB hint on the record is not a contradiction');
  // a record whose own stored id now names another Film (stale or reassigned) fails the identity proof
  withRecords([record('heatlid', [lb('heatlid')])]);
  const realResolver = context.FilmAggregateResolver;
  // the stub applies to the second resolution only: the first is the detail verdict's own
  const secondCall = replacement => { let calls = 0; return {...realResolver, resolveFilmIdentity: async (...args) => (++calls === 1 ? realResolver.resolveFilmIdentity(...args) : replacement(realResolver, args))}; };
  context.FilmAggregateResolver = secondCall(async () => ({verdict: 'found', filmId: 'film:other'}));
  assert.equal((await detail(encoded)).body.review.reason, 'review_identity_mismatch', 'a reassigned review record is refused');
  context.FilmAggregateResolver = secondCall(async () => ({verdict: 'conflict', reason: 'x'}));
  assert.equal((await detail(encoded)).body.review.reason, 'review_identity_mismatch', 'a record whose identity is no longer resolved is refused');
  // read-set coherence: a claim moves without any generation change after the detail read, after the subject resolution, and the generation moves before the snapshot is taken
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
  context.FilmAggregateResolver = realResolver;
  // after the detail verdict is complete (its own fence passed), while the snapshot is read
  const snapshotBefore = context.__snapshot;
  context.__snapshot = () => { move(); return snapshotBefore(); };
  await expectWithdrawn('claim moved after the detail verdict', ['identity_moved', 'review_identity_mismatch', 'review_identity_unproven']);
  context.__snapshot = snapshotBefore; unmove();
  context.FilmAggregateResolver = secondCall(async (real, args) => { const proof = await real.resolveFilmIdentity(...args); move(); return proof; });
  await expectWithdrawn('claim moved after the subject resolution', ['identity_moved']);
  unmove();
  const realSnapshot = context.__snapshot;
  context.FilmAggregateResolver = realResolver;
  context.__snapshot = () => { sqlite(file, "UPDATE film_person_authority SET cutover='held',generation=generation+1 WHERE id=1;UPDATE film_person_authority SET cutover='open',generation=generation+1 WHERE id=1;"); return realSnapshot(); };
  await expectWithdrawn('generation moved before the snapshot was acquired', ['identity_moved', 'review_identity_unproven']);
  context.__snapshot = realSnapshot;
  context.FilmAggregateResolver = realResolver;
  const refused = await detail(encoded);
  assert.equal(refused.body.verdict.verdict, 'found', 'every refusal above left the canonical verdict visible');
  assert.equal('item' in refused.body.review, true, 'and the real resolver proves the record again');

  // held pin
  withRecords([record('heatlid', [lb('heatlid')])]);
  const tuple = original().tuple;
  assert.equal((await detail(encoded, '?pin=' + encodeURIComponent(pinOf(tuple)))).body.review.state, 'member', 'the held pin matches the snapshot read');
  const other = {...tuple, generationEtag: 'g2'};
  assert.deepEqual((await detail(encoded, '?pin=' + encodeURIComponent(pinOf(other)))).body.review, {state: 'unavailable', reason: 'stale_pin'}, 'a different held pin never attaches another snapshot');
  assert.equal((await detail(encoded, '?pin=garbage')).body.review.reason, 'invalid_pin');

  // marker movement after the reads
  withRecords([record('heatlid', [lb('heatlid')])], {filmPersonGate: {state: 'open', generation: 2}});
  context.CanonicalCatalogReader = {catalogReaderStill: async () => { throw Object.assign(new Error('moved'), {code: 'film_person_generation_moved'}); }};
  const moved = await detail(encoded);
  assert.equal(moved.body.review.reason, 'film_person_generation_moved', 'a marker that moved during the overlay read refuses the overlay');
  assert.equal(moved.body.verdict.verdict, 'found');
  context.CanonicalCatalogReader = {catalogReaderStill: async () => {}};
  assert.equal((await detail(encoded)).body.review.state, 'member');
  delete context.CanonicalCatalogReader;
  context.__snapshot = original;
}
// a snapshot that cannot answer leaves the canonical verdict intact
{
  vm.runInContext('adminLoadSnapshot=async()=>({error:"programme_unavailable"})', context);
  const degraded = await get('/api/admin/film-id/' + encodeURIComponent('film:m1'));
  assert.equal(degraded.status, 200);
  assert.equal(degraded.body.verdict.verdict, 'found');
  assert.deepEqual(degraded.body.review, {state: 'unavailable', reason: 'programme_unavailable'});
  vm.runInContext('adminLoadSnapshot=async()=>{throw Object.assign(new Error("x"),{code:"owner_review_unavailable"})}', context);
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
