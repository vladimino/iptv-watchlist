// AIR-764 review P1.1a: the acceptance predicate of scripts/cohort-memory-workerd.mjs must fail closed. Pure fixture; no workerd, no network.
import assert from 'node:assert/strict';
import {validateArgs, validSample, validateRoundSamples, validateResults} from '../scripts/cohort-memory-validation.mjs';

const good = (route = '/api/programme', extra = {}) => ({route, status: 200, parsed: true, problems: [], idsHash: 'i1', castHash: 'c1', ...extra});
const sample = {used: 40e6, total: 60e6};

assert.deepEqual(validateArgs({rounds: 3, copies: 1, port: 8801, inspector: 9241}), []);
for (const bad of [{rounds: 0}, {rounds: -1}, {rounds: 2.5}, {rounds: NaN}, {copies: 0}, {copies: 'x'}, {port: 80}, {inspector: 70000}, {port: 9241}])
  assert.ok(validateArgs({rounds: 3, copies: 1, port: 8801, inspector: 9241, ...bad}).length > 0, 'rejected ' + JSON.stringify(bad));

assert.equal(validSample(sample), true);
for (const bad of [null, {used: NaN, total: 1}, {used: 0, total: 5}, {used: 5, total: 0}, {used: 9, total: 5}, {used: Infinity, total: Infinity}, {used: '5', total: '9'}])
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
