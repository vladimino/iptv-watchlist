// AIR-649: the opt-in domain sections of the typed Film read (`GET /api/catalog/film-id/<segment>?sections=…`), through the REAL built Worker over the full migration chain (sqlite D1 stand-in).
// One Film is one keyed D1 batch: the identity fence and every domain's own statement in one snapshot. Synthetic data only; no network, no R2.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as L from './prediction-p17e-bundle-lib.mjs';
import {plan, markerSql, obs} from './personal-facts-support.mjs';
import {d1Standin} from './d1-standin.mjs';
import {writeObservation} from '../src/personal-facts.js';
import {FILM_PAGE_SECTIONS, FILM_PAGE_STATEMENTS, FILM_PAGE_SHOWS_MAX as FILM_SHOWS_MAX, parseFilmPageSections} from '../src/film-page-sections.js';

const {q, AT, sqlite, plain, sha256} = L;
const ALL = FILM_PAGE_SECTIONS.join(',');
const HOUR = 3600000, now = Date.now();
const HASH = sha256('p17e:profile');

// ---- fixtures ----
const lines = [];
const legacy = L.loadBundle('dormant');
const seam = (extra = {}) => L.loadBundle('seam', {seam: {route: async () => ({route: 'film_id', token: 't1'}), ...extra}});
const RECOVERY = {coverage: 'canonical', ready: true, revision: 'r1', size: 0, deniesPrediction: () => false, deniesFingerprint: () => false, materiallyStale: () => false, observe: async () => ({coverage: 'canonical', ready: true, revision: 'r1'})};
async function ask(bundle, file, segment, query = '?sections=' + ALL, {method = 'GET', environment = null} = {}) {
  const wrapped = environment || L.envOf(file), original = console.log;
  lines.length = 0;
  console.log = line => { lines.push(String(line)); };
  let response;
  try { response = await bundle.worker.fetch(new Request('https://iptv.vladimino.workers.dev/api/catalog/film-id/' + segment + query, {method}), wrapped.env, {waitUntil() {}}); }
  finally { console.log = original; }
  const text = await response.text();
  return {http: response.status, text, body: text ? JSON.parse(text) : null, cache: response.headers.get('cache-control'), texts: wrapped.texts, gets: wrapped.gets, calls: wrapped.env.DB.calls, log: lines.filter(line => line.includes('film_section_refused')).map(line => JSON.parse(line))};
}
const display = (rating, extra = {}) => ({predictedRating: rating, probability4Plus: 0.6, confidence: 'medium', matchSignals: ['twist'], mainRisk: 'slow', tasteProfileVersion: 1, tasteProfileHash: HASH, fingerprintHash: 'f1', fingerprintSchemaVersion: 1, fingerprintPromptVersion: 1, predictionPromptVersion: 1, generatedAt: AT, ...extra});
const pointer = (file, key, value) => sqlite(file, `INSERT OR REPLACE INTO prediction_pointer (film_id,taste_profile_version,taste_profile_hash,fingerprint_hash,fingerprint_schema_version,prediction_prompt_version,predicted_rating,r2_key,content_sha256,updated_at,display_json) VALUES (${q(key)},1,${q(HASH)},'f1',1,1,${q(value.predictedRating)},'k','${'c'.repeat(64)}',${q(AT)},${q(JSON.stringify(value))});`);
const fingerprint = (file, key, mechanic = 'twist') => sqlite(file, `INSERT OR REPLACE INTO prediction_fingerprint (film_id,fingerprint_hash,schema_version,prompt_version,generated_at,r2_key,content_sha256,features_json) VALUES (${q(key)},'f1',1,1,${q(AT)},'k','${'c'.repeat(64)}',${q(JSON.stringify({fingerprintHash: 'f1', fingerprintSchemaVersion: 1, fingerprintPromptVersion: 1, plotMechanics: [mechanic], moodLabels: [], execution: {}}))});`);
// A showing as the writers store it: the storage key, its typed source reference and the Film it was bound to.
const show = (file, key, start, {channel = 'ch1', run = 'run-1', basis = 'programme', film = 'film:tmdb:5'} = {}) => sqlite(file, `INSERT INTO published_epg_show (programme_run_id,film_id,channel_id,start_ms,end_ms,channel,epg_title,basis,match_reason,source_lid,source_tmdb,canonical_film_id) VALUES (${q(run)},${q(key)},${q(channel)},${start},${start + 2 * HOUR},'Channel','T',${q(basis)},NULL,${q(key.startsWith('tmdb_') ? null : key)},${q(key.startsWith('tmdb_') ? key.slice(5) : null)},${q(film)});`);
const metadata = (file, id, genres = ['Drama']) => sqlite(file, `INSERT OR REPLACE INTO film_metadata (film_id,schema_version,year,runtime,synopsis,poster,url,genres_json,payload_json,content_sha256,updated_at) VALUES (${q(id)},1,2000,100,'S',NULL,NULL,${q(JSON.stringify(genres))},'{}','${'d'.repeat(64)}',${q(AT)});`);
let snapshots = 0;
function watchlist(file, lids, {drained = true, count = lids.length} = {}) {
  const version = L.plain(d1Standin(file).sql('SELECT version FROM watchlist_current WHERE id=1'))[0].version + 1, id = 'snap-' + version + '-' + snapshots++, sum = 'b'.repeat(64);
  sqlite(file, `INSERT INTO watchlist_staging (snapshot_id,attempt_id,expected_count,expected_sha256,started_at) VALUES (${q(id)},${q(id)},${lids.length},${q(sum)},${q(AT)});`
    + lids.map((lid, i) => `INSERT INTO watchlist_member (snapshot_id,ordinal,lid,title,year,url) VALUES (${q(id)},${i},${q(lid)},'T',2000,'https://letterboxd.com/film/x/');`).join('')
    + `INSERT INTO watchlist_snapshot (snapshot_id,version,scan_id,observed_at,committed_at,film_count,list_sha256,prev_version) VALUES (${q(id)},${version},'scan',${q(AT)},${q(AT)},${count},${q(sum)},${version - 1});`
    + `UPDATE watchlist_current SET version=${version},snapshot_id=${q(id)},list_sha256=${q(sum)},film_count=${lids.length},last_success_at=${q(AT)},effects_drained_version=${drained ? version : 'effects_drained_version'},revision=revision+1,updated_at=${q(AT)} WHERE id=1;`);
}
const member = (file, filmId, on = true) => sqlite(file, on ? `INSERT OR IGNORE INTO watchlist_film (film_id,updated_at) VALUES (${q(filmId)},${q(AT)});` : `DELETE FROM watchlist_film WHERE film_id=${q(filmId)};`);
const pending = (file, lid, state = 'pending') => sqlite(file, `INSERT OR REPLACE INTO watchlist_admission_pending (lid,first_seen_snapshot_id,first_seen_version,state,attempts,updated_at) VALUES (${q(lid)},'s',1,${q(state)},0,${q(AT)});`);
const profile = file => { L.activeProfile(file); sqlite(file, `UPDATE prediction_profile SET lineage_json=NULL;`); };
let tick = 0;
const clock = () => new Date(Date.parse(AT) + 1000 * tick++).toISOString();
const personal = async (file, filmId, kind, value) => writeObservation({DB: d1Standin(file)}, {filmId, kind, observation: await obs('k-' + filmId, kind, value, '2026-12-01T10:00:00.000Z', 'owner', {sourceRef: kind}), sourceKey: 'letterboxd:' + filmId, now: clock});
// A Film with every domain answering. There is no links.json, no ratings_view row and no ratings coverage anywhere: a proved prediction never depends on them.
async function world({id = 'film:tmdb:5', claims = [['tmdb', '5'], ['letterboxd', 'l5']], predict = ['tmdb_5'], listed = ['l5', 'other'], inWatchlist = true, shows = true, facts = true} = {}) {
  const file = L.blank();
  L.film(file, id, claims);
  sqlite(file, markerSql('A'));
  metadata(file, id);
  profile(file);
  for (const key of predict) { pointer(file, key, display(4)); fingerprint(file, key); }
  watchlist(file, listed);
  if (inWatchlist) member(file, id);
  if (shows) { show(file, 'l5', now + 3 * HOUR); show(file, 'tmdb_5', now - 5 * HOUR, {channel: 'ch2', basis: 'discovery'}); }
  if (facts) { await personal(file, id, 'watched', true); await personal(file, id, 'rating', 4.5); }
  return file;
}
const without = (sections, name) => Object.fromEntries(Object.entries(sections).filter(([key]) => key !== name));
const pinned = sections => ({watchlist: sections.watchlist, availability: sections.availability, personal: sections.personal, predictions: sections.predictions});

// ---- the query ----
{
  const parse = text => parseFilmPageSections(new URLSearchParams(text));
  assert.equal(parse(''), null);
  assert.deepEqual(parse('sections=predictions,watchlist&sections=watchlist'), {names: ['watchlist', 'predictions']}, 'names are deduplicated and ordered');
  for (const bad of ['sections=', 'sections=history', 'sections=watchlist,', 'sections=Watchlist']) assert.deepEqual(parse(bad), {invalid: true}, bad);
}

const base = await world();
// ---- the whole answer, the default answer byte for byte, HEAD, and the cost ----
{
  const before = sha256(fs.readFileSync(base));
  const plainAnswer = await ask(legacy, base, 'tmdb_5', ''), full = await ask(legacy, base, 'tmdb_5');

  assert.deepEqual([full.http, full.cache, full.body.contract, full.body.verdict, full.body.filmId], [200, 'no-store', 'film-detail/1', 'found', 'film:tmdb:5']);
  assert.deepEqual(Object.keys(plainAnswer.body.sections), ['metadata', 'credits'], 'no domain section without the parameter');
  assert.equal(plainAnswer.text, JSON.stringify({...full.body, sections: {metadata: full.body.sections.metadata, credits: full.body.sections.credits}}), 'the rest of the answer is byte-identical');
  const s = full.body.sections;
  assert.deepEqual(s.watchlist, {state: 'present', member: true});
  assert.deepEqual([s.availability.state, s.availability.coverage, s.availability.programmeRunId, s.availability.generation], ['present', 'known_only', 'run-1', 1]);
  assert.deepEqual(s.availability.shows.map(item => item.channelId), ['ch2', 'ch1'], 'the showings of both stored keys, by start');
  assert.equal(s.availability.lifecycle.nextStart, now + 3 * HOUR);
  assert.equal(s.availability.lifecycle.availableNow, true);
  assert.deepEqual(s.personal, {state: 'present', watched: {state: 'present', value: true}, rating: {state: 'present', value: 4.5}, coverage: {state: 'complete'}});
  assert.deepEqual([s.predictions.state, s.predictions.route, s.predictions.prediction.predictedRating, s.predictions.fingerprint.plotMechanics, s.predictions.freshness], ['present', 'legacy', 4, ['twist'], {state: 'current'}]);
  assert.equal(full.log.length, 0);
  assert.equal(sha256(fs.readFileSync(base)), before, 'a read writes nothing');
  assert.deepEqual(full.gets, [], 'no R2 read');
  const extra = full.texts.slice(-FILM_PAGE_STATEMENTS).join('\n');
  assert.ok(!/ratings_view|ratings_document|published_epg_document|watchlist_document/.test(extra), 'no ratings evidence and no stored document');

  // One batch of seven statements. The default answer carries its own closing fence inside its base batch; here the domain batch carries it instead.
  assert.equal(FILM_PAGE_STATEMENTS, 7);
  assert.equal(full.calls.batches - plainAnswer.calls.batches, 1, 'one more round trip for four domains');
  assert.equal(full.calls.queries - plainAnswer.calls.queries, 2, 'outside a batch only the serving-marker reads around the predictions section (P11a W5)');
  assert.equal(full.calls.statements - plainAnswer.calls.statements, 6, 'seven domain statements, minus the fence the base batch does not repeat');
  console.log('measured: default ' + JSON.stringify(plainAnswer.calls) + ', all sections ' + JSON.stringify(full.calls));

  const head = await ask(legacy, base, 'tmdb_5', undefined, {method: 'HEAD'});
  assert.deepEqual([head.http, head.text], [200, '']);
  const one = await ask(legacy, base, 'tmdb_5', '?sections=watchlist');
  assert.deepEqual(Object.keys(one.body.sections), ['metadata', 'credits', 'watchlist']);
  assert.equal(one.calls.statements - plainAnswer.calls.statements, 1, 'only the asked domain is read: its fence and statement, minus the base fence');

  for (const bad of ['?sections=history', '?sections=', '?sections=watchlist,nope']) {
    const refused = await ask(legacy, base, 'tmdb_5', bad);
    assert.deepEqual([refused.http, refused.body.verdict, refused.body.reason, refused.texts.length], [400, 'invalid', 'unknown_section', 0], bad);
  }
}

// ---- every statement is a seek ----
{
  // The marker rows and the current pointer are one-row tables; json_each, the materialized pin and the CTEs of the by-film read (anc, its alias a, anc_ids, capped, roots) are the driving sets. Nothing else may be scanned.
  // `active_profile` is the at-most-one-row active taste profile (AIR-1192).
  // `g` is the ADR 0267 carry pick over `published_epg_generation` (one narrow row per published run, no showings): the text the Finds page already runs, asked only while the pinned run has no replay mark.
  const small = /^SCAN (j|k|pin|g|a|c|v|r|active_profile|anc|anc_ids|capped|\(subquery-\d+\)|(\d+-ROW|CONSTANT) .*|json_each|.*VIRTUAL TABLE INDEX.*)/;
  const planOf = async (bundle, file) => {
    const answer = await ask(bundle, file, 'tmdb_5');
    const seen = [];
    for (const text of answer.texts.slice(-FILM_PAGE_STATEMENTS)) {
      const steps = plan(file, text);
      const scans = steps.filter(step => /^SCAN/.test(step));
      seen.push(...scans);
      for (const step of scans) assert.match(step, small, text.slice(0, 160));
      for (const step of steps) assert.ok(!/AUTOMATIC/.test(step), 'an automatic index reads the whole table: ' + step);
      for (const table of ['published_epg_show', 'watchlist_member', 'personal_fact', 'prediction_pointer', 'prediction_fingerprint', 'film_external_id', 'film_prediction_pointer', 'film_prediction_version', 'prediction_recovery_intent', 'watchlist_admission_pending'])
        for (const step of steps) assert.ok(!new RegExp('^SCAN ' + table).test(step), table + ' is scanned');
    }
    return answer.texts.slice(-FILM_PAGE_STATEMENTS).map(text => plan(file, text));
  };
  const plans = await planOf(legacy, base);
  const has = pattern => assert.ok(plans.flat().some(step => pattern.test(step)), String(pattern) + '\n' + plans.flat().join('\n'));
  has(/^SEARCH s USING INDEX published_epg_show_by_film \(canonical_film_id=\? AND programme_run_id=\?\)/);
  has(/^SEARCH watchlist_film USING .*\(film_id=\?\)/);
  has(/^SEARCH i USING .*prediction_recovery_intent_one_active \(film_id=\?\)/);
  has(/^SEARCH p USING .*prediction_pointer_1 \(film_id=\?\)/);
  has(/^SEARCH f USING .*prediction_fingerprint_1 \(film_id=\?\)/);
  await planOf(seam({recovery: async () => RECOVERY}), base);
}

// ---- a proved prediction needs no ratings link, showing, membership or personal fact (films shaped like 319341 and 734044) ----
{
  const file = await world({listed: ['other'], inWatchlist: false, shows: false, facts: false});
  const {http, body} = await ask(legacy, file, 'tmdb_5'), s = body.sections;
  assert.deepEqual([http, s.predictions.state, s.predictions.prediction.predictedRating], [200, 'present', 4]);
  assert.deepEqual(s.watchlist, {state: 'present', member: false});
  assert.deepEqual([s.availability.state, s.availability.coverage, s.availability.shows, s.availability.reason, s.availability.lifecycle.nextStart], ['present', 'known_only', [], 'no_known_shows', null], 'a retained Film without showings is never absent');
  assert.deepEqual(s.personal, {state: 'unknown', watched: {state: 'unknown'}, rating: {state: 'unknown'}, coverage: {state: 'complete'}, reason: 'no_recorded_fact'}, 'unknown is never false');

  // Explicit false and explicit "no rating" are facts.
  await personal(file, 'film:tmdb:5', 'watched', false); await personal(file, 'film:tmdb:5', 'rating', null);
  const facts = (await ask(legacy, file, 'tmdb_5', '?sections=personal')).body.sections.personal;
  assert.deepEqual([facts.state, facts.watched, facts.rating], ['present', {state: 'present', value: false}, {state: 'absent'}]);

  // Membership is the Film's own row: a listed or unresolved Letterboxd id neither adds it nor makes the answer unknown.
  pending(file, 'other');
  watchlist(file, ['l5'], {drained: false});
  const ask1 = async () => (await ask(legacy, file, 'tmdb_5', '?sections=watchlist')).body.sections.watchlist;
  assert.deepEqual(await ask1(), {state: 'present', member: false});
  member(file, 'film:tmdb:5');
  assert.deepEqual(await ask1(), {state: 'present', member: true});
  member(file, 'film:tmdb:5', false);
  assert.deepEqual(await ask1(), {state: 'present', member: false});

  // A Film without any Letterboxd id (the reported case) is answered like any other.
  const noLid = await world({claims: [['tmdb', '5']], listed: ['other'], inWatchlist: false});
  assert.deepEqual((await ask(legacy, noLid, 'tmdb_5', '?sections=watchlist')).body.sections.watchlist, {state: 'present', member: false});
  member(noLid, 'film:tmdb:5');
  assert.deepEqual((await ask(legacy, noLid, 'tmdb_5', '?sections=watchlist')).body.sections.watchlist, {state: 'present', member: true});
}

// ---- no stored prediction; a TV-only Film; a cut list ----
{
  const file = await world({predict: []});
  const none = (await ask(legacy, file, 'tmdb_5', '?sections=predictions')).body.sections.predictions;
  assert.deepEqual([none.state, none.reason, none.prediction, none.route], ['unknown', 'no_stored_prediction', null, 'legacy'], 'only film_id may say absent');

  const tv = await world({id: 'film:tv:9', claims: [['tmdb_tv', '9']], predict: [], shows: false, facts: false});
  const {body} = await ask(legacy, tv, encodeURIComponent('film:tv:9')), s = body.sections;
  assert.deepEqual(s.watchlist, {state: 'present', member: true});
  assert.deepEqual([s.availability.state, s.availability.reason, s.availability.shows], ['unknown', 'no_verified_alias', []]);
  assert.deepEqual([s.predictions.state, s.predictions.reason], ['unknown', 'no_verified_alias']);
  assert.equal(s.personal.state, 'unknown');

  for (let i = 0; i <= FILM_SHOWS_MAX; i++) show(file, 'tmdb_5', now + (10 + i) * HOUR, {channel: 'c' + i});
  const cut = (await ask(legacy, file, 'tmdb_5', '?sections=availability')).body.sections.availability;
  assert.deepEqual([cut.state, cut.reason, cut.shows.length], ['partial', 'shows_limit', FILM_SHOWS_MAX]);
}

// ---- Finds carry-over (ADR 0267): until the pinned run has replayed Discovery, the Discovery rows of the last replayed run are still showings of a Film ----
{
  const file = await world({shows: false});
  sqlite(file, `INSERT INTO published_epg_generation (programme_run_id,phase,published_at,payload_sha256,created_at,discovery_replayed_at) VALUES ('run-0','published','2026-11-24T10:00:00.000Z','${'e'.repeat(64)}','2026-11-24T10:00:00.000Z','2026-11-24T11:00:00.000Z');`);
  show(file, 'tmdb_5', now + 4 * HOUR, {run: 'run-0', basis: 'discovery'});
  show(file, 'tmdb_5', now + 6 * HOUR, {run: 'run-0', basis: 'programme'});
  const read = async () => (await ask(legacy, file, 'tmdb_5', '?sections=availability')).body.sections.availability;
  const carried = await read();
  assert.deepEqual([carried.state, carried.programmeRunId, carried.carryRunId, carried.shows.map(item => item.start)], ['present', 'run-1', 'run-0', [now + 4 * HOUR]]);
  sqlite(file, `UPDATE published_epg_generation SET discovery_replayed_at=${q(AT)} WHERE programme_run_id='run-1';`);
  const replayed = await read();
  assert.deepEqual([replayed.carryRunId, replayed.shows, replayed.reason], [undefined, [], 'no_known_shows']);
}

// ---- two stored predictions of one Film: the value of the permanent page, typed partial ----
{
  const file = await world({predict: ['tmdb_5', 'l5']});
  const equal = (await ask(legacy, file, 'tmdb_5', '?sections=predictions')).body.sections.predictions;
  assert.deepEqual([equal.state, equal.reason, equal.prediction.predictedRating, equal.candidates.length], ['partial', 'uniqueness_unproved', 4, 2]);
  pointer(file, 'l5', display(2.5)); fingerprint(file, 'l5', 'heist');
  const differ = (await ask(legacy, file, 'tmdb_5', '?sections=predictions')).body.sections.predictions;
  assert.deepEqual([differ.state, differ.reason, differ.freshness], ['partial', 'candidates_differ', {state: 'current'}]);
  assert.deepEqual(differ.candidates, [{storageId: 'tmdb_5', predictedRating: 4, probability4Plus: 0.6, confidence: 'medium', shown: true}, {storageId: 'l5', predictedRating: 2.5, probability4Plus: 0.6, confidence: 'medium', shown: false}]);
  // The numeric key's prediction and fingerprint are the ones shown.
  assert.equal(differ.prediction.predictedRating, 4);
  // The numeric key wins only when it holds a prediction.
  sqlite(file, "DELETE FROM prediction_pointer WHERE film_id='tmdb_5';");
  const single = (await ask(legacy, file, 'tmdb_5', '?sections=predictions')).body.sections.predictions;
  assert.deepEqual([single.state, single.prediction.predictedRating, single.fingerprint.plotMechanics, single.candidates], ['present', 2.5, ['heist'], undefined]);
}

// ---- freshness is typed and hides nothing ----
{
  const file = await world();
  const fresh = async () => { const p = (await ask(legacy, file, 'tmdb_5', '?sections=predictions')).body.sections.predictions; assert.deepEqual([p.state, p.prediction.predictedRating], ['present', 4]); return p.freshness; };
  pointer(file, 'tmdb_5', display(4, {tasteProfileVersion: 1, tasteProfileHash: 'older'}));
  const stale = await fresh();
  assert.equal(stale.state, 'stale'); assert.ok(stale.reason);
  sqlite(file, "DELETE FROM film_metadata;");
  assert.deepEqual(await fresh(), {state: 'unknown', reason: 'genres_unavailable'});
  pointer(file, 'tmdb_5', display(4));
  assert.deepEqual(await fresh(), {state: 'current'}, 'an exact match needs no genres');
  sqlite(file, `INSERT INTO prediction_recovery_cohort (cohort_id,idempotency_key,scope_hash,request_digest,mode,film_count,state,created_at,expires_at) VALUES ('pr_000000000000000000000000','idem-key-0123456789','${'1'.repeat(64)}','${'2'.repeat(64)}','prediction_only',1,'active','2026-12-10T10:00:00.000Z','2999-01-01T00:00:00.000Z');`);
  const intent = await import('../src/prediction-recovery-intent.js');
  const token = intent.predictionToken(display(4));
  sqlite(file, `INSERT INTO prediction_recovery_intent (cohort_id,film_id,canonical_film_id,tmdb,mode,prediction_token,state,created_at,expires_at) VALUES ('pr_000000000000000000000000','tmdb_5','film:tmdb:5','5','prediction_only',${q(token)},'active','2026-12-10T10:00:00.000Z','2999-01-01T00:00:00.000Z');`);
  assert.deepEqual(await fresh(), {state: 'stale', reason: 'recovery_requested'});
  sqlite(file, 'UPDATE prediction_profile SET active=0;');
  assert.deepEqual(await fresh(), {state: 'unknown', reason: 'profile_missing'});
}

// ---- one domain closed alone: every other section is unchanged, HTTP 200, one line, no id ----
{
  const full = pinned((await ask(legacy, base, 'tmdb_5')).body.sections);
  const copy = () => { const file = L.blank(); fs.copyFileSync(base, file); return file; };
  for (const [section, reason, text] of [
    ['watchlist', 'watchlist_unavailable', 'DROP TRIGGER IF EXISTS watchlist_membership_authority_required; DELETE FROM watchlist_membership_authority;'],
    ['availability', 'published_epg_unavailable', "UPDATE published_epg_authority SET cutover='held' WHERE id=1;"],
    ['personal', 'stage_not_open', "UPDATE personal_stage SET state='held' WHERE stage='A';"],
    ['predictions', 'prediction_domain_unavailable', "UPDATE prediction_pointer SET display_json='{' WHERE film_id='tmdb_5';"],
  ]) {
    const file = copy();
    sqlite(file, text);
    const got = await ask(legacy, file, 'tmdb_5');
    assert.deepEqual([got.http, got.body.verdict, got.body.sections[section].state, got.body.sections[section].reason], [200, 'found', 'unavailable', reason], section);
    assert.deepEqual(without(pinned(got.body.sections), section), without(full, section), section + ' alone');
    assert.deepEqual(got.log, [{event: 'film_section_refused', section, state: 'unavailable', reason}]);
  }
}

// ---- redirect, long chain, retired, conflict, absent, a moved identity, a failed batch ----
{
  const file = await world();
  let to = 'film:tmdb:5';
  for (const from of ['film:old:1', 'film:old:2', 'film:old:3']) { L.film(file, from); sqlite(file, `INSERT INTO film_redirect (from_id,to_film_id,at) VALUES (${q(from)},${q(to)},${q(AT)});`); to = from; }
  const direct = await ask(legacy, file, 'tmdb_5'), moved = await ask(legacy, file, encodeURIComponent('film:old:3'));
  assert.deepEqual([moved.http, moved.body.verdict, moved.body.filmId], [200, 'redirected', 'film:tmdb:5']);
  assert.deepEqual(pinned(moved.body.sections), pinned(direct.body.sections), 'the longest chain starves no section: the ceiling counts this batch only');

  // Two Films claim one number; a retired number; an unknown number.
  L.film(file, 'film:tmdb:6', [['tmdb', '6', 1, 1]]); L.film(file, 'film:x:6', [['tmdb', '6', 1, 1]]);
  L.film(file, 'film:tmdb:8', [['tmdb', '8', 0, 0]]);
  sqlite(file, `INSERT INTO tmdb_retirement_decision (request_id,film_id,kind,lid,movie_id,tv_id,evidence_json,confirmation_json,origin,payload_json,recorded_at) VALUES ('r1','film:tmdb:8','retire','l8','8','88','{}',${q(JSON.stringify({by: 'owner', at: AT, source: 'synthetic'}))},'owner_request','{}',${q(AT)});`);
  for (const [segment, http, verdict] of [['tmdb_6', 409, 'conflict'], ['tmdb_8', 410, 'retired'], ['tmdb_777', 404, 'absent']]) {
    const plainAnswer = await ask(legacy, file, segment, ''), got = await ask(legacy, file, segment);
    assert.deepEqual([got.http, got.body.verdict], [http, verdict], segment);
    assert.equal(got.text, plainAnswer.text, 'no surviving Film: the ordinary answer, and no domain read');
    assert.equal(got.calls.batches, 1, 'the identity read\'s own first batch and no other');
  }

  // The identity moves between the resolver and the batch.
  for (const [segment, change] of [['tmdb_5', "INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:tmdb:5','letterboxd','l5b',1,0);"]]) {
    const wrapped = L.envOf(file), batch = wrapped.env.DB.batch.bind(wrapped.env.DB);
    wrapped.env.DB.batch = async list => { if (list.some(item => item.text.includes('published_epg_authority'))) sqlite(file, change); return batch(list); };
    const got = await ask(legacy, file, segment, undefined, {environment: wrapped});
    assert.deepEqual([got.http, got.body.verdict, got.body.reason, got.body.sections], [503, 'unavailable', 'identity_moved', undefined]);
  }
  const wrapped = L.envOf(file), batch = wrapped.env.DB.batch.bind(wrapped.env.DB);
  wrapped.env.DB.batch = async list => { if (list.some(item => item.text.includes('published_epg_authority'))) throw new Error('D1_ERROR: network lost tmdb_5'); return batch(list); };
  const failed = await ask(legacy, file, 'tmdb_5', undefined, {environment: wrapped});
  assert.deepEqual([failed.http, failed.body.reason, failed.body.sections], [503, 'film_page_read_unavailable', undefined], 'one failed batch is a typed 503, never a saved copy');
  const cause = lines.map(line => { try { return JSON.parse(line); } catch { return {}; } }).find(line => line.event === 'film_read_refusal_cause');
  assert.deepEqual([cause.path, cause.reason], ['/api/catalog/film-id/:id', 'film_page_read_unavailable']);
  assert.ok(!JSON.stringify(cause).includes('tmdb_5'));
}

// ---- the film_id route: its own statements, recovery facts, conflict, absence, a moved route ----
{
  const file = await world();
  await L.relational(file, 'film:tmdb:5', {rating: 3});
  const facts = seam({recovery: async () => RECOVERY}), dark = seam();
  const got = await ask(facts, file, 'tmdb_5'), p = got.body.sections.predictions;
  assert.deepEqual([p.state, p.route, p.prediction.predictedRating], ['present', 'film_id', 3], 'the legacy row (4) is not read');
  assert.ok(!got.texts.some(text => L.LEGACY_TABLES.test(text)), 'no legacy prediction or recovery table is named');
  assert.equal(got.calls.batches, 1 + (await ask(facts, file, 'tmdb_5', '')).calls.batches);
  const denied = (await ask(seam({recovery: async () => ({...RECOVERY, deniesPrediction: () => true})}), file, 'tmdb_5', '?sections=predictions')).body.sections.predictions;
  assert.deepEqual([denied.state, denied.prediction.predictedRating, denied.freshness], ['present', 3, {state: 'stale', reason: 'recovery_requested'}]);
  const unproved = (await ask(dark, file, 'tmdb_5', '?sections=predictions')).body.sections.predictions;
  assert.deepEqual([unproved.state, unproved.prediction.predictedRating, unproved.freshness.state, unproved.freshness.reason], ['present', 3, 'unknown', 'prediction_view_recovery_unproven'], 'without recovery facts the prediction stays shown');

  const absent = (await ask(facts, await world(), 'tmdb_5', '?sections=predictions')).body.sections.predictions;
  assert.deepEqual([absent.state, absent.prediction], ['absent', null]);
  const conflicted = await world(); await L.relational(conflicted, 'film:tmdb:5', {conflict: true});
  assert.equal((await ask(facts, conflicted, 'tmdb_5', '?sections=predictions')).body.sections.predictions.state, 'conflict');

  let asked = 0;
  const moving = await ask(seam({recovery: async () => RECOVERY, route: async () => ({route: 'film_id', token: 't' + (asked++ ? 2 : 1)})}), file, 'tmdb_5');
  assert.deepEqual([moving.http, moving.body.sections.predictions.state, moving.body.sections.predictions.prediction, moving.body.sections.predictions.reason], [200, 'unavailable', null, 'prediction_view_route_moved']);
  assert.deepEqual(without(pinned(moving.body.sections), 'predictions'), without(pinned(got.body.sections), 'predictions'));
  const unreadable = (await ask(seam({route: async () => { throw new Error('x'); }}), file, 'tmdb_5')).body.sections;
  assert.deepEqual([unreadable.predictions.state, unreadable.predictions.route, unreadable.watchlist.state], ['unavailable', 'unknown', 'present'], 'never the other route');
}
console.log('film-page-sections: ok');
