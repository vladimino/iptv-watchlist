// Owner correction of one discovery observation: assign one canonical movie id, or reject one id already on that
// decision. The pure rules, the guarded routes, and the next resolver chunk's respect for the marker.
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import {webcrypto, createHash} from 'node:crypto';
import {scoped,scopedImports} from '../scripts/bundle-scope.mjs';
import {MemoryBucket} from './memory-bucket.mjs';
import * as Identity from '../src/domain/discovery-identity-review.js';
import * as DI from '../src/domain/discovery-observation-index.js';
import {OBS_IDENTITY_REASON_COPY, obsIdentityBlocked, obsIdentityPreviewText} from '../src/admin/discovery-recovery-view.js';

const source = fs.readFileSync('src/domain/discovery-identity-review.js', 'utf8');
assert.doesNotMatch(source, /\bfetch\b|BUCKET|Date\.now|new Date\(/, 'the identity module is pure');
for (const reason of Identity.DISCOVERY_IDENTITY_REASONS) assert.equal(typeof OBS_IDENTITY_REASON_COPY[reason], 'string', reason);
assert.deepEqual(Identity.identityFromTitle(), {ok: false, reason: 'title_only', tmdbId: null});
assert.equal(Identity.identityMovieId('11'), '11');
assert.equal(Identity.identityMovieId('0'), null);
assert.equal(Identity.identityMovieId('tmdb_tv:11'), null);
assert.equal(Identity.identityStoreAuthority({phase: 'published', programmeRunId: 'run-1'}).authority, 'r2');
assert.equal(Identity.identityStoreAuthority({phase: 'published', programmeRunId: 'run-1', identityAuthority: 'd1'}).reason, 'unknown_authority');
assert.equal(Identity.identityStoreAuthority({phase: 'building', programmeRunId: 'run-1'}).reason, 'unknown_authority');
assert.equal(Identity.identityStoreAuthority({phase: 'published', programmeRunId: 'run-1'}, {supported: false, mode: 'd1'}).reason, 'unknown_authority');
assert.equal(Identity.identityStoreAuthority({phase: 'published', programmeRunId: 'run-1'}, {supported: true, mode: 'r2'}).authority, 'r2');
assert.equal(Identity.parseIdentityVersion('a'.repeat(64) + ':assign:11').effect, 'assign');
assert.equal(Identity.parseIdentityVersion('a'.repeat(64) + ':reject:11').tmdbId, '11');
assert.equal(Identity.parseIdentityVersion('short:assign:11'), null);

const offerInput = (extra = {}) => ({
  record: {key: 'тихий|2001', decisionHash: 'a'.repeat(64), year: 2001, confirmedTmdbId: null, decision: {status: 'needs_verification', tmdbId: null, scoring: {status: 'accepted', reason: 'unique', acceptedTmdbId: '11', scorerVersion: '1'}, rejectedTmdbIds: [], ownerIdentity: null}},
  index: {state: 'fresh', complete: true},
  generation: {phase: 'published', programmeRunId: 'run-1'},
  series: {state: 'continuing', at: null},
  ...extra,
});
let offer = Identity.identityOffer(offerInput());
assert.equal(offer.available, true);
assert.deepEqual(offer.trusted, []);
assert.deepEqual(offer.hypothesis, {tmdbId: '11', source: 'scoring', trusted: false});
assert.deepEqual(offer.rejectable, ['11']);
assert.equal(Identity.identityOffer(offerInput({index: {state: 'fresh', complete: false}})).reason, 'index_incomplete');
assert.equal(Identity.identityOffer(offerInput({index: {state: 'stale', complete: true}})).reason, 'index_not_current');
assert.equal(Identity.identityOffer(offerInput({generation: {phase: 'published', programmeRunId: 'run-1', programmeAuthority: 'd1'}})).reason, 'unknown_authority');
assert.equal(Identity.identityOffer(offerInput({series: {state: 'live_writer'}})).reason, 'writer_active');
assert.equal(Identity.identityOffer(offerInput({record: {...offerInput().record, decision: {status: 'ambiguous', scoring: null, rejectedTmdbIds: []}}})).reason, 'identity_ambiguous');

const film = {id: 'tmdb_11', tmdbId: '11', canonicalIdentity: 'tmdb:11', year: 2001, title: 'Тихий'};
const record = offerInput().record;
assert.equal(Identity.identityCommand(record, {effect: 'assign', tmdbId: '11', basis: 'это тот'}, film).ok, true);
assert.equal(Identity.identityCommand(record, {effect: 'assign', tmdbId: '11', basis: 'это тот'}, {...film, year: 1990}).reason, 'year_conflict');
assert.equal(Identity.identityCommand(record, {effect: 'assign', tmdbId: '11', basis: 'это тот'}, {...film, canonicalIdentity: 'tmdb_tv:11'}).reason, 'tmdb_tv');
assert.equal(Identity.identityCommand(record, {effect: 'assign', tmdbId: '11', basis: 'это тот'}, {...film, conflictingTmdbIds: ['11', '12']}).reason, 'conflicting_identity');
assert.equal(Identity.identityCommand(record, {effect: 'assign', tmdbId: '11', basis: 'это тот'}, null).reason, 'film_absent');
assert.equal(Identity.identityCommand(record, {effect: 'assign', tmdbId: '11', basis: 'это тот'}, undefined).reason, 'catalogue_unread');
assert.equal(Identity.identityCommand({...record, year: null}, {effect: 'assign', tmdbId: '11', basis: 'это тот'}, film).reason, 'year_unknown');
assert.equal(Identity.identityCommand({...record, year: null, confirmedTmdbId: '11'}, {effect: 'assign', tmdbId: '11', basis: 'это тот'}, {...film, year: null}).ok, true);
assert.equal(Identity.identityCommand(record, {effect: 'assign', tmdbId: '11', basis: '   '}, film).reason, 'basis_required');
assert.equal(Identity.identityCommand(record, {effect: 'reject', tmdbId: '11', basis: 'не тот'}, null).ok, true);
assert.equal(Identity.identityCommand(record, {effect: 'reject', tmdbId: '99', basis: 'не тот'}, null).reason, 'not_on_decision');
const ambiguous = {...record, confirmedTmdbId: '11', decision: {status: 'ambiguous', scoring: {acceptedTmdbId: '22'}}};
assert.equal(Identity.identityCommand(ambiguous, {effect: 'assign', tmdbId: '22', basis: 'это тот'}, {...film, tmdbId: '22', canonicalIdentity: 'tmdb:22', id: 'tmdb_22'}).reason, 'ambiguous_needs_stronger');
assert.equal(Identity.identityCommand(ambiguous, {effect: 'assign', tmdbId: '11', basis: 'это тот'}, film).ok, true);
const previous = {status: 'needs_verification', attempts: 2, evidenceKey: 'ev', scoring: {acceptedTmdbId: '11'}, terminalReason: 'awaiting_confirmation'};
const assigned = Identity.appliedIdentityDecision(previous, {effect: 'assign', tmdbId: '11', basis: 'это тот'}, {at: '2026-11-01T12:00:00.000Z', requestId: 'req-1', programmeRunId: 'run-1'});
assert.equal(assigned.status, 'verified');
assert.equal(assigned.identitySource, 'owner');
assert.equal(assigned.terminalReason, null);
assert.equal(assigned.evidenceKey, 'ev');
assert.equal(assigned.filmId, 'tmdb_11');
const rejected = Identity.appliedIdentityDecision(previous, {effect: 'reject', tmdbId: '11', basis: 'не тот'}, {at: '2026-11-01T12:00:00.000Z', requestId: 'req-1', programmeRunId: 'run-1'});
assert.equal(rejected.status, 'needs_verification');
assert.equal(rejected.terminalReason, null);
assert.equal(rejected.retryAt, null);
assert.deepEqual(rejected.rejectedTmdbIds, ['11']);
assert.equal(rejected.evidenceKey, 'ev');
assert.equal(Identity.identityCommand({...record, decision: rejected}, {effect: 'reject', tmdbId: '11', basis: 'не тот'}, null).reason, 'already_current');
const shown = {identity: offer, observation: {title: 'Тихий', key: 'тихий|2001'}, index: {programmeRunId: 'run-1'}};
assert.equal(obsIdentityPreviewText(shown, {identityEffect: 'reject', identityTarget: '11'}), 'Сейчас: гипотеза 11 → Станет: id 11 заблокирован только у наблюдения «Тихий».');
assert.equal(obsIdentityPreviewText(shown, {identityEffect: 'assign', identityTarget: ''}), '');
assert.match(obsIdentityBlocked(shown, {identityEffect: 'reject', identityTarget: '99', identityBasis: 'не тот'}), /уже стоит на этом решении/);

const sha = text => createHash('sha256').update(text).digest('hex');
const memory = new MemoryBucket();
const log = {puts: [], gets: []};
const hooks = {beforePut: null, afterGet: null, putError: null, putNull: null};
const tmdbUrls = [];
const bucket = {
  async get(key) {log.gets.push(key); const object = await memory.get(key); return hooks.afterGet ? hooks.afterGet(key, object) : object;},
  async head(key) {return memory.head(key);},
  async put(key, body, options = {}) {
    if (hooks.beforePut) await hooks.beforePut(key, body, options);
    if (hooks.putError && hooks.putError(key)) throw new Error('r2 put failed');
    if (hooks.putNull && hooks.putNull(key, options)) return null;
    const saved = await memory.put(key, body, options);
    if (saved) log.puts.push(key);
    return saved;
  },
  async delete() {throw new Error('nothing here deletes');},
  async list() {throw new Error('nothing here lists');},
};
let clock = Date.parse('2026-11-01T12:00:00.000Z'), tmdbCalls = 0;
const FrozenDate = class extends Date {constructor(...args) {super(...(args.length ? args : [clock]));} static now() {return clock;}};
const context = vm.createContext({Response, Request, Headers, URL, URLSearchParams, AbortSignal, Date: FrozenDate, Intl, Map, Set, JSON, TextEncoder, TextDecoder, Uint8Array, crypto: webcrypto, console: {log() {}, error() {}, warn() {}}, setTimeout, structuredClone, encodeURIComponent, decodeURIComponent,
  fetch: async url => {tmdbCalls++; tmdbUrls.push(String(url)); return new Response(JSON.stringify(String(url).includes('/search/') ? {total_pages: 1, results: []} : {id: 11, title: 'Тихий', original_title: 'Quiet', release_date: '2001-01-01', runtime: 95}));}});
vm.runInContext(scoped('src/domain/discovery-observation-index.js', 'DiscoveryIndex'), context);
for (const file of ['src/domain/film-person.js', 'src/domain/prediction-versions.js', 'src/domain/film-history.js', 'src/domain/prediction-quality.js', 'src/domain/profile-impact.js', 'src/domain/prediction-compatibility.js', 'src/domain/fingerprint-compatibility.js', 'src/domain/scored-resolution.js', 'src/domain/resolution-acceptance.js', 'src/sources.js', 'src/ratings-seed.js', 'src/discovery.js', 'src/letterboxd-facts.js', 'src/domain/prediction-confidence.js', 'src/enrichment.js', 'src/letterboxd-diary.js', 'src/filter-presets.js']) vm.runInContext(fs.readFileSync(file, 'utf8'), context);
vm.runInContext(scoped('src/domain/film-search.js','FilmSearch')+'\n'+scopedImports('src/domain/admin-query.js','AdminQuery','const {normalizeFilmSearchText:fold}=FilmSearch;'), context);
vm.runInContext(fs.readFileSync('src/admin/owner-reviews.js', 'utf8'), context);
vm.runInContext(fs.readFileSync('src/admin/read.js', 'utf8'), context);
vm.runInContext(scoped('src/domain/data-health.js', 'DataHealth'), context);
vm.runInContext(scoped('src/domain/limbo-inventory.js', 'LimboInventory'), context);
vm.runInContext(fs.readFileSync('src/admin/limbo.js', 'utf8'), context);
vm.runInContext(scoped('src/domain/admin-actions.js', 'AdminActions'), context);
vm.runInContext(scoped('src/domain/discovery-identity-review.js', 'DiscoveryIdentity'), context);
vm.runInContext(scoped('src/domain/discovery-recovery.js', 'DiscoveryRecovery'), context);
vm.runInContext(fs.readFileSync('src/admin/discovery-recovery.js', 'utf8'), context);
vm.runInContext(fs.readFileSync('src/worker.js', 'utf8').replace('export default', 'globalThis.worker='), context);
const env = {BUCKET: bucket, TMDB_API_READ_ACCESS_TOKEN: 'test', TMDB_REQUEST_INTERVAL_MS: 0};
context.env = env;
const ORIGIN = 'https://iptv.example', RUN = '11111111-1111-4111-8111-111111111111';
const H = 3600000;
const MAP = 'epg/discovery-resolution.json', CATALOG = 'epg/discovered-films.json';
const KEY = 'тихий берег|2001', OTHER = 'громкий берег|2002';
const iso = ms => new Date(clock + ms).toISOString();
const show = start => ({channelId: 'c1', channel: 'Первый', start, end: start + 2 * H});
const candidate = (key, extra = {}) => ({key, title: 'Тихий берег', normalizedTitle: key.split('|')[0], year: Number(key.split('|')[1]) || null, duration: 95, durations: [95], shows: [show(clock + 3 * H)], seenInLatestSnapshot: true, lastSeenAt: clock - H, lastAiring: clock + 3 * H, ...extra});
const evidenceOf = item => vm.runInContext('candidateEvidence(__c)', Object.assign(context, {__c: item}));
const json = async key => {const object = await memory.get(key); return object ? JSON.parse(await object.text()) : null;};
const put = (key, value) => memory.put(key, JSON.stringify(value));
const canonical = extra => ({id: 'tmdb_11', tmdbId: '11', canonicalIdentity: 'tmdb:11', title: 'Тихий берег', year: 2001, ...extra});
async function seed(decisionExtra = {}, options = {}) {
  memory.objects.clear();
  hooks.beforePut = hooks.afterGet = hooks.putError = hooks.putNull = null;
  const items = [candidate(KEY), candidate(OTHER, {title: 'Громкий берег'})];
  const decisions = {
    [KEY]: {status: 'needs_verification', attempts: 2, evidenceKey: evidenceOf(items[0]), lastAttemptAt: iso(-H), checkedAt: iso(-H), retryAt: null, terminalReason: null, scoring: {scorerVersion: '1', status: 'accepted', reason: 'unique', acceptedTmdbId: '11'}, ...decisionExtra},
    [OTHER]: {status: 'no_confident_match', attempts: 1, evidenceKey: evidenceOf(items[1]), retryAt: null, terminalReason: null},
  };
  await put('epg/published-generation.json', {phase: 'published', programmeRunId: RUN, ...(options.authority ? {identityAuthority: options.authority} : {})});
  await put('epg/generations/' + RUN + '/discovery-latest.json', {programmeRunId: RUN, items});
  await put(MAP, decisions);
  await put(CATALOG, {tmdb_11: canonical(options.film || {})});
  await put('epg/resolver-continuation.json', {stage: 'paused', reason: null, remainingChunks: 6, programmeRunId: RUN, at: iso(-H)});
  await put('epg/discovery-status.json', {stage: 'complete', at: iso(-H), programmeRunId: RUN});
  context.__source = {programmeRunId: RUN, items};
  context.__decisions = decisions;
  if (options.skipIndex) return;
  const written = await vm.runInContext('saveObservationIndex(env,__source,__decisions,async()=>true,{kind:"resolver_chunk",hopId:"hop-seed"})', context);
  assert.equal(written.written, true);
  if (options.partial) {
    const manifest = await json(DI.observationIndexManifestKey(RUN));
    manifest.coverage.complete = false;
    manifest.coverage.eligible = manifest.coverage.indexed + 5;
    await put(DI.observationIndexManifestKey(RUN), manifest);
  }
  log.puts = []; log.gets = []; tmdbCalls = 0; tmdbUrls.length = 0;
}
const request = (path, init) => context.worker.fetch(new Request(ORIGIN + path, init), env, {waitUntil() {throw new Error('no background work');}});
const get = async path => {const response = await request(path); return {status: response.status, body: await response.json()};};
const headers = (action = 'discovery_identity_correct') => ({'Cf-Access-Jwt-Assertion': 'header.payload.signature', Origin: ORIGIN, 'X-IPTV-Admin-Action': action, 'Content-Type': 'application/json'});
const post = async (action, body, extra) => {const response = await request('/api/admin/discovery-recovery/' + action, {method: 'POST', headers: headers(extra), body: JSON.stringify(body)}); return {status: response.status, body: await response.json()};};
let n = 0;
const idem = () => 'idem-identity-' + String(++n).padStart(8, '0');
const view = () => get('/api/admin/discovery-recovery?key=' + encodeURIComponent(KEY));
async function confirm(effect, tmdbId = '11', basis = 'это тот фильм', extra = {}) {
  const answer = await view();
  return {answer, issued: await post('identity-confirm', {key: KEY, pin: answer.body.pin, idempotencyKey: extra.idempotencyKey || idem(), accepted: true, effect, tmdbId, basis, ...extra.body})};
}

await seed();
let seen = await view();
assert.equal(seen.status, 200);
assert.equal(seen.body.identity.available, true);
assert.deepEqual(seen.body.identity.trusted, []);
assert.equal(seen.body.identity.hypothesis.tmdbId, '11');
assert.equal(seen.body.identity.hypothesis.trusted, false);
assert.equal(tmdbCalls, 0);
assert.equal(log.gets.includes(CATALOG), false, 'GET does not read the catalogue');
assert.equal(log.gets.includes(MAP), false, 'GET does not read the resolution map');
assert.deepEqual(log.puts, []);

const assign = await confirm('assign');
assert.equal(assign.issued.status, 200, JSON.stringify(assign.issued.body));
assert.equal(assign.issued.body.confirmation.capability, 'discovery_identity_correct');
assert.equal(assign.issued.body.command.effect, 'assign');
assert.equal(assign.issued.body.plan.after.status, 'verified');
assert.equal(assign.issued.body.plan.after.tmdbId, '11');
assert.equal((await json(MAP))[KEY].status, 'needs_verification', 'confirm writes no decision');
const reused = await post('identity-confirm', {key: KEY, pin: assign.answer.body.pin, idempotencyKey: assign.issued.body.confirmation.idempotencyKey, accepted: true, effect: 'reject', tmdbId: '11', basis: 'не тот'});
assert.equal(reused.body.refusal, 'idempotency_conflict');
const beforeMap = JSON.stringify(await json(MAP));
const executed = await post('identity-correct', {confirmation: assign.issued.body.confirmation});
assert.equal(executed.body.state, 'succeeded', JSON.stringify(executed.body));
assert.equal(executed.body.replayed, false);
assert.equal(executed.body.application.shows, 'next_ordinary_chunk');
assert.equal(executed.body.application.catalog, true);
assert.deepEqual(executed.body.application.consumers, ['resolution_decision']);
const written = (await json(MAP))[KEY];
assert.equal(written.status, 'verified');
assert.equal(written.identitySource, 'owner');
assert.equal(written.tmdbId, '11');
assert.equal(written.ownerIdentity.basis, 'это тот фильм');
assert.equal(written.ownerIdentity.requestId, assign.issued.body.confirmation.idempotencyKey);
assert.equal((await json(MAP))[OTHER].status, 'no_confident_match');
assert.notEqual(JSON.stringify(await json(MAP)), beforeMap);
assert.equal(tmdbCalls, 0, 'the correction calls no one');
const again = await view();
assert.equal(again.body.indexed, true, 'an assigned observation stays readable on the verified index');
assert.equal(again.body.identity.coverage.scope, 'current_verified');
assert.equal(again.body.identity.current.status, 'verified');
assert.equal(again.body.identity.current.tmdbId, '11');
assert.equal(again.body.identity.available, true);
const replay = await post('identity-correct', {confirmation: assign.issued.body.confirmation});
assert.equal(replay.body.replayed, true);
assert.equal(replay.body.durable, true);
assert.equal(replay.body.receipt.state, 'succeeded');

await seed();
const rejectedIssue = await confirm('reject', '11', 'не тот фильм');
assert.equal(rejectedIssue.issued.status, 200, JSON.stringify(rejectedIssue.issued.body));
const rejectedRun = await post('identity-correct', {confirmation: rejectedIssue.issued.body.confirmation});
assert.equal(rejectedRun.body.state, 'succeeded', JSON.stringify(rejectedRun.body));
assert.equal(rejectedRun.body.application.shows, 'not_this_action');
assert.equal(Identity.identityApplication('reject', {authority: 'r2'}, {}).shows, 'not_this_action');
assert.equal(Identity.identityApplication('reject', {authority: 'd1'}, {}).shows, 'not_this_action');
assert.equal(Identity.identityApplication('reject', {authority: 'd1', current: {status: 'needs_verification', tmdbId: '11'}}, {tmdbId: '11'}).shows, 'not_this_action', 'a D1 reject of a non-verified hypothesis does not claim show deletion');
assert.equal(Identity.identityApplication('reject', {authority: 'd1', current: {status: 'verified', tmdbId: '9278'}}, {tmdbId: '9278'}).shows, 'cleared_assigned_rows');
const blocked = (await json(MAP))[KEY];
assert.deepEqual(blocked.rejectedTmdbIds, ['11']);
assert.notEqual(blocked.status, 'verified');
assert.equal(blocked.evidenceKey, (await json(MAP))[KEY].evidenceKey);
const second = await confirm('reject', '11', 'ещё раз');
assert.equal(second.issued.body.reason, 'already_current');
assert.equal(second.issued.status, 409);
assert.equal(JSON.stringify((await json(MAP))[KEY].rejectedTmdbIds), JSON.stringify(['11']));

await seed();
assert.equal((await confirm('assign', '11', 'это тот', {body: {tmdbId: '99'}})).issued.body.reason, 'film_absent');
assert.equal((await confirm('reject', '99', 'не тот')).issued.body.reason, 'not_on_decision');
assert.equal((await confirm('assign', '11', '   ')).issued.body.reason, 'basis_required');
await put(CATALOG, {tmdb_11: canonical({year: 1980})});
assert.equal((await confirm('assign')).issued.body.reason, 'year_conflict');
await put(CATALOG, {tmdb_11: canonical({canonicalIdentity: 'tmdb_tv:11'})});
assert.equal((await confirm('assign')).issued.body.reason, 'tmdb_tv');
await put(CATALOG, {tmdb_11: canonical({conflictingTmdbIds: ['11', '12']})});
assert.equal((await confirm('assign')).issued.body.reason, 'conflicting_identity');
assert.equal((await json(MAP))[KEY].status, 'needs_verification');
assert.equal((await post('identity-confirm', {key: KEY, pin: (await view()).body.pin, idempotencyKey: idem(), accepted: true, effect: 'assign', tmdbId: '11', basis: 'это тот'}, 'discovery_reconsider')).status, 403);

await seed({}, {partial: true});
assert.equal((await view()).body.identity.reason, 'index_incomplete');
assert.equal((await confirm('assign')).issued.body.reason, 'index_incomplete');
await seed({}, {authority: 'd1'});
assert.equal((await view()).body.identity.reason, 'unknown_authority');
await seed();
const issued = await confirm('assign');
await put(MAP, {...await json(MAP), [KEY]: {...(await json(MAP))[KEY], attempts: 9}});
const stale = await post('identity-correct', {confirmation: issued.issued.body.confirmation});
assert.ok(['stale_pin', 'record_changed', 'eligibility_changed'].includes(stale.body.receipt?.refusal || stale.body.refusal), JSON.stringify(stale.body));
assert.equal((await json(MAP))[KEY].attempts, 9);
assert.notEqual((await json(MAP))[KEY].identitySource, 'owner');

await seed();
const leased = await confirm('assign');
await put('epg/resolver-lease.json', {id: 'chunk-hop', expiresAt: clock + 60000});
const held = await post('identity-correct', {confirmation: leased.issued.body.confirmation});
assert.equal(held.body.refusal, 'lease_held');
assert.equal((await json(MAP))[KEY].status, 'needs_verification');

await seed();
const racing = await confirm('assign');
hooks.beforePut = async (key, value, options) => {
  if (key === MAP && options.onlyIf?.etagMatches) {hooks.beforePut = null; await memory.put(MAP, JSON.stringify({...(await json(MAP)), extra: {status: 'verified', tmdbId: '8'}}));}
};
const lost = await post('identity-correct', {confirmation: racing.issued.body.confirmation});
assert.equal(lost.body.state, 'failed');
assert.equal((await json(MAP)).extra.tmdbId, '8');
assert.notEqual((await json(MAP))[KEY].identitySource, 'owner');

await seed();
const unknown = await confirm('assign');
hooks.afterGet = (key, object) => key === MAP && log.puts.includes(MAP) ? null : object;
const unclear = await post('identity-correct', {confirmation: unknown.issued.body.confirmation});
assert.equal(unclear.body.state, 'unknown');
hooks.afterGet = null;
const landed = (await json(MAP))[KEY];
assert.equal(landed.identitySource, 'owner', 'the put landed; the receipt does not claim failure');
const blind = await post('identity-correct', {confirmation: unknown.issued.body.confirmation});
assert.equal(blind.body.replayed, true);
assert.equal(blind.body.receipt.state, 'unknown');
assert.equal((await json(MAP))[KEY].identitySource, 'owner');

// A terminal rejection becomes eligible. The next ordinary chunk searches for another id and does not fetch the rejected movie.
await seed({terminalReason: 'repeated_uncertain_match', retryAt: iso(48 * H)});
const marked = await confirm('reject', '11', 'не тот фильм');
assert.equal((await post('identity-correct', {confirmation: marked.issued.body.confirmation})).body.state, 'succeeded');
const cleared = (await json(MAP))[KEY];
assert.equal(cleared.terminalReason, null);
assert.equal(cleared.retryAt, null);
assert.equal(cleared.attempts, 2);
context.report = {runId: RUN, films: []};
await put('programme.json', context.report);
await put('epg/published-generation.json', {phase: 'published', programmeRunId: RUN});
const waiting = await json(MAP);
waiting[OTHER] = {...waiting[OTHER], retryAt: iso(48 * H), evidenceKey: evidenceOf(candidate(OTHER, {title: 'Громкий берег'}))};
await put(MAP, waiting);
tmdbCalls = 0;
tmdbUrls.length = 0;
await vm.runInContext('resolveDiscoveryBatch(env,report,4)', context);
const afterChunk = (await json(MAP))[KEY];
assert.equal(afterChunk.attempts > 2, true, 'the observation was eligible and the chunk processed it');
assert.equal(tmdbUrls.some(url => url.includes('/movie/11')), false, 'the rejected movie detail is not fetched');
assert.equal(tmdbUrls.some(url => url.includes('/search/')), true, 'the chunk searches for a different id');
assert.deepEqual(afterChunk.rejectedTmdbIds, ['11']);
assert.equal(afterChunk.ownerIdentity.effect, 'reject');
assert.notEqual(afterChunk.status, 'verified');
assert.notEqual(afterChunk.identitySource, 'known_epg_alias');

await seed({status: 'verified', tmdbId: '11', filmId: 'tmdb_11', identitySource: 'owner', canonicalIdentity: 'tmdb:11', ownerIdentity: {effect: 'assign', tmdbId: '11', basis: 'это тот', at: iso(-H), requestId: 'req-owner', programmeRunId: RUN}, scoring: {acceptedTmdbId: '11'}});
await put(CATALOG, {tmdb_11: canonical({shows: []})});
const parked = await json(MAP);
parked[OTHER] = {...parked[OTHER], retryAt: iso(48 * H), evidenceKey: evidenceOf(candidate(OTHER, {title: 'Громкий берег'}))};
await put(MAP, parked);
context.__decisions = await json(MAP);
await vm.runInContext('saveObservationIndex(env,__source,__decisions,async()=>true,{kind:"resolver_chunk"})', context);
context.report = {runId: RUN, films: []};
await put('programme.json', context.report);
tmdbCalls = 0;
await vm.runInContext('resolveDiscoveryBatch(env,report,4)', context);
const kept = (await json(MAP))[KEY];
assert.equal(kept.identitySource, 'owner');
assert.equal(kept.tmdbId, '11');
assert.ok(((await json(CATALOG)).tmdb_11.shows || []).length > 0, 'the cheap pass updates shows of the owner-verified film');
assert.equal(tmdbCalls, 0);

// ADR 0178 (A1), review of PR 796: the whole-ledger screening and alias transitions keep the fence of a revoked owner assign.
// The observation is screened as non-film, then gains the confirmed id of the revoked assign (a confirmed id outranks screening):
// the cheap pass must not re-verify that id, and the fence must still be stored.
{
  const fence = {tmdbId: '11', requestId: 'req-original-000001', revokedBy: 'req-revoke-00000001', at: iso(-H)};
  await seed({revokedOwnerAssign: fence});
  const ledger = items => put('epg/generations/' + RUN + '/discovery-latest.json', {programmeRunId: RUN, items});
  const other = candidate(OTHER, {title: 'Громкий берег'});
  const run = async () => {
    const decisions = await json(MAP);
    decisions[OTHER] = {...decisions[OTHER], retryAt: iso(48 * H), evidenceKey: evidenceOf(other)};
    await put(MAP, decisions);
    context.report = {runId: RUN, films: []};
    await put('programme.json', context.report);
    await vm.runInContext('resolveDiscoveryBatch(env,report,4)', context);
    return (await json(MAP))[KEY];
  };
  await ledger([candidate(KEY, {title: 'Show: Episode 5'}), other]);
  const screened = await run();
  assert.equal(screened.status, 'excluded_nonfilm', 'the title is screened as non-film');
  assert.deepEqual(screened.revokedOwnerAssign, fence, 'the whole-ledger screening transition keeps the fence');
  await ledger([candidate(KEY, {title: 'Show: Episode 5', confirmedTmdbId: '11'}), other]);
  const after = await run();
  assert.notEqual(after.identitySource, 'known_epg_alias', 'the revoked id is not re-verified from the confirmed id');
  assert.notEqual(after.status === 'verified' ? after.tmdbId : null, '11');
  assert.deepEqual(after.revokedOwnerAssign, fence, 'the fence is still stored');
}

// A wrong automatic verification is readable from the verified index and can be rejected or replaced. GET does not parse the map.
await seed({status: 'verified', tmdbId: '99', filmId: 'tmdb_99', canonicalIdentity: 'tmdb:99', identitySource: 'tmdb_detail', scoring: {scorerVersion: '1', status: 'accepted', reason: 'unique', acceptedTmdbId: '99'}});
log.gets = [];
const wrong = await view();
assert.equal(wrong.body.indexed, true);
assert.equal(wrong.body.identity.available, true, JSON.stringify(wrong.body.identity));
assert.equal(wrong.body.identity.coverage.scope, 'current_verified');
assert.equal(wrong.body.identity.coverage.complete, true);
assert.equal(wrong.body.identity.current.tmdbId, '99');
assert.equal(wrong.body.identity.current.status, 'verified');
assert.equal(log.gets.includes(MAP), false, 'a verified read does not parse the resolution map');
assert.equal(log.gets.some(key => key.includes('discovery-latest')), false, 'a verified read does not parse the ledger');
const rejectedVerified = await confirm('reject', '99', 'это не тот фильм');
assert.equal(rejectedVerified.issued.status, 200, JSON.stringify(rejectedVerified.issued.body));
assert.match(rejectedVerified.issued.body.plan.before.status, /verified/);
assert.equal(rejectedVerified.issued.body.plan.after.tmdbId, null);
const rejectedVerifiedRun = await post('identity-correct', {confirmation: rejectedVerified.issued.body.confirmation});
assert.equal(rejectedVerifiedRun.body.state, 'succeeded', JSON.stringify(rejectedVerifiedRun.body));
const corrected = (await json(MAP))[KEY];
assert.equal(corrected.status, 'needs_verification');
assert.equal(corrected.tmdbId, null);
assert.equal(corrected.terminalReason, null);
assert.deepEqual(corrected.rejectedTmdbIds, ['99']);
assert.equal((await json(MAP))[OTHER].status, 'no_confident_match');
await seed({status: 'verified', tmdbId: '99', filmId: 'tmdb_99', canonicalIdentity: 'tmdb:99', identitySource: 'tmdb_detail', scoring: {acceptedTmdbId: '99'}});
const replaced = await confirm('assign', '11', 'это другой фильм');
assert.equal(replaced.issued.status, 200, JSON.stringify(replaced.issued.body));
assert.equal((await post('identity-correct', {confirmation: replaced.issued.body.confirmation})).body.state, 'succeeded');
assert.equal((await json(MAP))[KEY].tmdbId, '11');
assert.equal((await json(MAP))[KEY].status, 'verified');
assert.equal((await json(MAP))[KEY].identitySource, 'owner');
const verifiedManifest = await json(DI.observationVerifiedManifestKey(RUN));
verifiedManifest.coverage.complete = false;
verifiedManifest.coverage.eligible = verifiedManifest.coverage.indexed + 4;
await put(DI.observationVerifiedManifestKey(RUN), verifiedManifest);
const partialVerified = await view();
assert.equal(partialVerified.body.identity.reason, 'index_incomplete');
assert.equal((await confirm('reject', '11', 'не тот')).issued.status, 409);

// The final action-record put can fail after the decision landed. The answer is not success, and the same confirmation stores the receipt without writing the decision again.
async function failFinalReceipt(mode) {
  await seed();
  const issued = await confirm('assign');
  let armed = false;
  const fail = key => {
    if (!armed && key === MAP) {armed = true; return false;}
    return armed && key.startsWith('admin/actions/discovery_identity_correct/');
  };
  if (mode === 'throw') hooks.putError = fail;
  else hooks.putNull = fail;
  const first = await post('identity-correct', {confirmation: issued.issued.body.confirmation});
  hooks.putError = hooks.putNull = null;
  assert.equal(first.body.decisionReadBack, true, mode + ' ' + JSON.stringify(first.body));
  assert.equal(first.body.durable, false);
  assert.notEqual(first.body.state, 'succeeded');
  assert.equal(first.body.receipt, null);
  assert.equal(first.status, 409);
  const landed = (await json(MAP))[KEY];
  assert.equal(landed.identitySource, 'owner');
  assert.equal(landed.tmdbId, '11');
  const snapshot = JSON.stringify(landed);
  const second = await post('identity-correct', {confirmation: issued.issued.body.confirmation});
  assert.equal(second.body.reconciled, true, mode + ' ' + JSON.stringify(second.body));
  assert.equal(second.body.durable, true);
  assert.equal(second.body.receipt.state, 'succeeded');
  assert.equal(JSON.stringify((await json(MAP))[KEY]), snapshot, 'reconciliation does not write the decision again');
  const third = await post('identity-correct', {confirmation: issued.issued.body.confirmation});
  assert.equal(third.body.replayed, true);
  assert.equal(third.body.durable, true);
  assert.equal(third.body.receipt.state, 'succeeded');
}
await failFinalReceipt('throw');
await failFinalReceipt('cas');

// Receipt-only recovery accepts the stored issuance only. A rewritten confirmation writes nothing, and an expired original does not forge a receipt.
function scopeFingerprint(text) {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index++) hash = Math.imul(hash ^ text.charCodeAt(index), 0x01000193) >>> 0;
  return hash.toString(16).padStart(8, '0');
}
function canonicalScope(value) {
  if (Array.isArray(value)) return '[' + value.map(canonicalScope).join(',') + ']';
  if (value && typeof value === 'object') return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonicalScope(value[key])).join(',') + '}';
  return JSON.stringify(value ?? null);
}
await seed();
const boundIssue = await confirm('assign');
let boundArmed = false;
hooks.putNull = key => {
  if (!boundArmed && key === MAP) {boundArmed = true; return false;}
  return boundArmed && key.startsWith('admin/actions/discovery_identity_correct/');
};
const boundFirst = await post('identity-correct', {confirmation: boundIssue.issued.body.confirmation});
hooks.putNull = null;
assert.equal(boundFirst.body.decisionReadBack, true);
const boundMap = JSON.stringify(await json(MAP));
const boundKey = 'admin/actions/discovery_identity_correct/v1/' + boundIssue.issued.body.confirmation.idempotencyKey + '.json';
const boundRecord = await json(boundKey);
assert.equal(boundRecord.state, 'running');
assert.equal(boundRecord.receipt, null);
const quiet = () => log.puts.length;
for (const edited of [
  {...boundIssue.issued.body.confirmation, confirmedAt: '2020-01-01T00:00:00.000Z'},
  {...boundIssue.issued.body.confirmation, expiresAt: '2099-01-01T00:00:00.000Z'},
]) {
  const puts = quiet();
  const refused = await post('identity-correct', {confirmation: edited});
  assert.equal(refused.body.refusal, 'confirmation_mismatch', JSON.stringify(refused.body));
  assert.equal(refused.body.receipt ?? null, null);
  assert.equal(JSON.stringify(await json(MAP)), boundMap);
  assert.equal(quiet(), puts, 'a mismatched confirmation does not put');
  assert.equal((await json(boundKey)).receipt, null);
}
const otherScope = JSON.parse(boundIssue.issued.body.confirmation.scopeKey);
otherScope.records[0].version = otherScope.records[0].version.replace(':assign:', ':reject:');
const otherKey = canonicalScope(otherScope);
const otherEffect = {...boundIssue.issued.body.confirmation, scopeKey: otherKey, scopeFingerprint: scopeFingerprint(otherKey)};
const effectPuts = quiet();
const effectRefusal = await post('identity-correct', {confirmation: otherEffect});
assert.equal(effectRefusal.body.refusal, 'confirmation_mismatch', JSON.stringify(effectRefusal.body));
assert.equal(JSON.stringify(await json(MAP)), boundMap);
assert.equal(quiet(), effectPuts);
const drifted = await json(boundKey);
drifted.command = {...drifted.command, effect: 'reject', tmdbId: '11'};
await put(boundKey, drifted);
const driftPuts = quiet();
const driftRefusal = await post('identity-correct', {confirmation: boundIssue.issued.body.confirmation});
assert.equal(driftRefusal.body.refusal, 'confirmation_mismatch');
assert.equal(quiet(), driftPuts);
await put(boundKey, boundRecord);
const expiredStored = await json(boundKey);
expiredStored.issued = {...expiredStored.issued, confirmedAt: '2020-01-01T00:00:00.000Z', expiresAt: '2020-01-01T00:10:00.000Z'};
await put(boundKey, expiredStored);
const expiredConfirmation = {...boundIssue.issued.body.confirmation, confirmedAt: expiredStored.issued.confirmedAt, expiresAt: expiredStored.issued.expiresAt};
const expiredPuts = quiet();
const expired = await post('identity-correct', {confirmation: expiredConfirmation});
assert.equal(expired.status, 409);
assert.equal(expired.body.refusal, 'confirmation_expired', JSON.stringify(expired.body));
assert.equal(expired.body.decisionReadBack, true);
assert.equal(expired.body.receipt, null);
assert.equal(expired.body.durable, false);
assert.equal(JSON.stringify(await json(MAP)), boundMap, 'an expired confirmation does not write the decision again');
assert.equal(quiet(), expiredPuts, 'an expired confirmation stores no receipt');
assert.equal((await json(boundKey)).state, 'running');
assert.equal((await json(boundKey)).receipt, null);

// Mode d1, and an unreadable v8 marker, write nothing even when the R2 pointer matches or lags.
const publishedTables = ['published_epg_authority', 'published_epg_cas', 'published_epg_generation', 'published_epg_document', 'published_epg_member', 'published_epg_show', 'published_epg_stage', 'published_epg_stage_chunk', 'published_epg_stage_row'];
function publishedDb({version, tables, authority, explode}) {
  return {prepare(sql) {
    return {bind() {return {
      async first() {
        if (explode) throw new Error(explode);
        if (sql.includes('schema_contract')) return {version};
        if (sql.includes('published_epg_authority')) return authority;
        return null;
      },
      async all() {return {results: (tables || []).map(name => ({name}))};},
    };}};
  }};
}
await seed();
env.DB = publishedDb({version: 8, tables: publishedTables, authority: {mode: 'd1', programmeRunId: 'other-run', mirrorProgrammeRunId: 'older-run'}});
assert.equal((await view()).body.identity.reason, 'unknown_authority');
assert.equal((await confirm('assign')).issued.status, 409);
assert.notEqual((await json(MAP))[KEY].identitySource, 'owner');
env.DB = publishedDb({version: 8, tables: publishedTables, authority: {mode: 'd1', programmeRunId: RUN, mirrorProgrammeRunId: RUN}});
assert.equal((await view()).body.identity.reason, 'unknown_authority');
assert.equal((await confirm('assign')).issued.body.reason, 'unknown_authority');
assert.notEqual((await json(MAP))[KEY].identitySource, 'owner');
env.DB = publishedDb({version: 8, tables: [], authority: null});
assert.equal((await view()).body.identity.reason, 'unknown_authority');
env.DB = publishedDb({version: 8, tables: publishedTables, authority: {mode: 'r2', programmeRunId: RUN}});
assert.equal((await view()).body.identity.available, true);
env.DB = publishedDb({version: 6, tables: [], authority: {mode: 'd1'}});
assert.equal((await view()).body.identity.available, true, 'schema before the published-EPG tables keeps the R2 fence');
delete env.DB;
assert.equal((await view()).body.identity.available, true);

console.log('Discovery identity review: trusted id, explicit reject, verified wrong match, receipt reconciliation, D1 fence, title-only, year and television conflicts, stale and partial index, lease, CAS, unknown read-back, chunk eligibility passed');
