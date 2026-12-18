// AIR-764 review P1.1a: the acceptance predicate of scripts/cohort-memory-workerd.mjs must fail closed. Pure fixture; no workerd, no network.
import assert from 'node:assert/strict';
import {validateArgs, validSample, validateRoundSamples, validateResults} from '../scripts/cohort-memory-validation.mjs';

const good = (route = '/api/programme', extra = {}) => ({route, status: 200, parsed: true, problems: [], idsHash: 'i1', castHash: 'c1', ...extra});
const sample = {used: 40e6, total: 60e6, embedder: 2048, backing: 4096};

assert.deepEqual(validateArgs({rounds: 3, copies: 1, port: 8801, inspector: 9241}), []);
for (const bad of [{rounds: 0}, {rounds: -1}, {rounds: 2.5}, {rounds: NaN}, {copies: 0}, {copies: 'x'}, {port: 80}, {inspector: 70000}, {port: 9241}])
  assert.ok(validateArgs({rounds: 3, copies: 1, port: 8801, inspector: 9241, ...bad}).length > 0, 'rejected ' + JSON.stringify(bad));

assert.equal(validSample(sample), true);
for (const bad of [null, {used: NaN, total: 1, embedder: 0, backing: 0}, {used: 0, total: 5, embedder: 0, backing: 0}, {used: 5, total: 0, embedder: 0, backing: 0}, {used: 9, total: 5, embedder: 0, backing: 0}, {used: Infinity, total: Infinity, embedder: 0, backing: 0}, {used: '5', total: '9', embedder: 0, backing: 0}, {used: 40e6, total: 60e6}, {used: 40e6, total: 60e6, embedder: -1, backing: 0}, {used: 40e6, total: 60e6, embedder: 0, backing: NaN}])
  assert.equal(validSample(bad), false, JSON.stringify(bad));

assert.deepEqual(validateRoundSamples([[sample], [null, sample]], 2), []);
assert.ok(validateRoundSamples([[sample], [null, null]], 2).some(m => /round 1 has no valid/.test(m)), 'a round with no valid sample fails even when another round has many');
assert.ok(validateRoundSamples([[sample, sample, sample], []], 2).some(m => /round 1 has no valid/.test(m)));
assert.ok(validateRoundSamples([[sample, {used: 9, total: 5}]], 1).some(m => /invalid heap sample/.test(m)));
assert.ok(validateRoundSamples([[sample]], 2).length > 0, 'a missing round fails');

assert.deepEqual(validateResults([good(), good()], 2), []);
assert.ok(validateResults([good()], 2).some(m => /expected 2 responses/.test(m)), 'a missing response fails');
// A rejected fetch is a failure, not a skipped row, even when it still counts toward the expected number.
assert.ok(validateResults([good(), {route: '/api/watchlist', status: 'error', parsed: false, error: 'TypeError: fetch failed', problems: ['x']}], 2).some(m => /status error/.test(m)));
assert.ok(validateResults([good(), good('/api/programme', {status: 503})], 2).some(m => /status 503/.test(m)));
assert.ok(validateResults([good(), good('/api/programme', {parsed: false})], 2).some(m => /not JSON/.test(m)));
assert.ok(validateResults([good(), good('/api/programme', {problems: ['/api/programme: c0 cast differs from the oracle']})], 2).some(m => /c0 cast differs/.test(m)));
assert.ok(validateResults([good(), good('/api/programme', {problems: undefined})], 2).some(m => /not oracle-checked/.test(m)));
assert.ok(validateResults([good(), good('/api/programme', {idsHash: 'i2'})], 2).some(m => /ids hash is not stable/.test(m)));
assert.ok(validateResults([good(), good('/api/programme', {castHash: 'c2'})], 2).some(m => /cast hash is not stable/.test(m)));
// Different routes may differ from each other; stability is per route.
assert.deepEqual(validateResults([good(), good('/api/catalog/available', {idsHash: 'f', castHash: 'o'})], 2), []);
console.log('cohort-memory-harness-validation: ok');

// AIR-764 attribution slice: the oracle, fixture counts, profile and CDP answers.
{
  const {validateOracle, validateFixtureCounts, validateProfile, cdpFailure} = await import('../scripts/cohort-memory-validation.mjs');
  const credit = n => ({id: 'p' + n, name: 'N' + n, holder: 'person:p' + n, original: 'N' + n});
  const canonical = Object.fromEntries(Array.from({length: 1100}, (_, i) => ['c' + i, {directors: [credit('d' + i)], actors: [credit('a' + i)]}]));
  const good = {kind: 'e6', stats: {kind: 'e6', films: 1100, creditRows: 2200, directorCredits: 1100, actorCredits: 1100, uniqueHolders: 2200}, canonical};
  assert.deepEqual(validateOracle(good), []);
  assert.deepEqual(validateOracle({kind: 'control'}), []);
  assert.ok(validateOracle(null).length && validateOracle({}).length && validateOracle({kind: 'x'}).length, 'missing or unknown kind');
  assert.ok(validateOracle({kind: 'control', canonical}).length, 'control must not carry a cast');
  assert.ok(validateOracle({kind: 'e6', stats: good.stats}).length, 'a fan-out kind without a cast');
  const truncated = {...good, canonical: Object.fromEntries(Object.entries(canonical).slice(0, 1099))};
  assert.ok(validateOracle(truncated).some(p => /1099|missing or malformed/.test(p)), 'truncated oracle');
  const hole = {...good, canonical: {...canonical, c500: {directors: [], actors: []}}};
  assert.ok(validateOracle(hole).some(p => /c500/.test(p)), 'an empty director list is malformed');
  const emptyName = {...good, canonical: {...canonical, c7: {directors: [{...credit('x'), name: ''}], actors: []}}};
  assert.ok(validateOracle(emptyName).some(p => /c7/.test(p)));
  assert.ok(validateOracle({...good, stats: {...good.stats, uniqueHolders: 5}}).some(p => /disagrees/.test(p)), 'stats that contradict the cast');
  assert.ok(validateOracle({...good, stats: {...good.stats, kind: 'dense50'}}).length, 'stats of another kind');
  assert.deepEqual(validateFixtureCounts(good, {credits: 2200, directors: 1100, actors: 1100, holders: 2200}), []);
  assert.ok(validateFixtureCounts(good, {credits: 2199, directors: 1100, actors: 1099, holders: 2200}).length);
  assert.ok(validateFixtureCounts(good, null).length && validateFixtureCounts(good, {credits: 2200, directors: 1100, actors: 1100, holders: 2199}).length);
  assert.deepEqual(validateFixtureCounts({kind: 'control'}, null), []);
  const profile = {sampledAllocatedMiB: 69.9, byPhase: [{}], byOrigin: [{}], topSelfFunctions: [{}]};
  assert.deepEqual(validateProfile(profile), []);
  for (const bad of [null, {...profile, sampledAllocatedMiB: 0}, {...profile, sampledAllocatedMiB: NaN}, {...profile, byOrigin: []}, {...profile, byPhase: undefined}]) assert.ok(validateProfile(bad).length);
  assert.deepEqual(cdpFailure('m', {}), []);
  assert.ok(cdpFailure('HeapProfiler.enable', null).length && cdpFailure('HeapProfiler.startSampling', {__cdpError: {code: -32601, message: 'not found'}}).length);
}

// AIR-764 current-main peak-memory slice: isolate accounting, RSS, snapshot and allocation-sample validators.
{
  const {isolateAccounted, validRssSample, validateRoundRss, validateSnapshot, validateAllocationSamples} = await import('../scripts/cohort-memory-validation.mjs');
  assert.equal(isolateAccounted(sample), 40e6 + 2048 + 4096);
  assert.equal(validRssSample({rss: 80e6}), true);
  for (const bad of [null, {rss: 0}, {rss: -1}, {rss: NaN}, {rss: '9'}]) assert.equal(validRssSample(bad), false, JSON.stringify(bad));
  assert.deepEqual(validateRoundRss([[{rss: 80e6}], [null, {rss: 81e6}]], 2), []);
  assert.ok(validateRoundRss([[{rss: 80e6}], [null, null]], 2).some(m => /round 1 has no valid RSS/.test(m)));
  assert.ok(validateRoundRss([[{rss: 80e6}, {rss: 0}]], 1).some(m => /invalid RSS/.test(m)));
  assert.deepEqual(validateSnapshot({nodes: 10, retainedBytes: 1000}), []);
  assert.ok(validateSnapshot(null).length && validateSnapshot({nodes: 0, retainedBytes: 1}).length && validateSnapshot({nodes: 1, retainedBytes: 0}).length);
  assert.deepEqual(validateAllocationSamples([{size: 4096, nodeId: 1, ordinal: 1}]), []);
  assert.ok(validateAllocationSamples([]).length && validateAllocationSamples([{size: 0, ordinal: 1}]).length && validateAllocationSamples([{size: 10}]).length);
}
console.log('cohort-memory-harness-validation isolate/rss/snapshot: ok');
