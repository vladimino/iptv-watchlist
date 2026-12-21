// AIR-764. The acceptance predicate of scripts/cohort-memory-workerd.mjs, kept pure so a focused test can feed it failed evidence. Every function returns a list of problems;
// an empty list is the only success. Nothing here reads a file, a socket or a clock.
const positiveInteger = value => Number.isInteger(value) && value > 0;
export function validateArgs({rounds, copies, port, inspector}) {
  const problems = [];
  if (!positiveInteger(rounds)) problems.push('--rounds must be a positive integer, got ' + rounds);
  if (!positiveInteger(copies)) problems.push('--concurrent must be a positive integer, got ' + copies);
  for (const [name, value] of [['--port', port], ['--inspector', inspector]]) if (!Number.isInteger(value) || value < 1024 || value > 65535) problems.push(name + ' must be an integer from 1024 to 65535, got ' + value);
  if (port === inspector) problems.push('--port and --inspector must differ');
  return problems;
}
// A heap sample is valid only when used and committed are finite and positive, committed is not below used, and the isolate-accounting fields workerd
// now returns (embedderHeapUsedSize, backingStorageSize) are finite and not negative. Those two fields are part of the sample: a missing field is invalid.
const finiteNonNegative = value => Number.isFinite(value) && value >= 0;
export const validSample = sample => !!sample && Number.isFinite(sample.used) && Number.isFinite(sample.total) && sample.used > 0 && sample.total > 0 && sample.total >= sample.used && finiteNonNegative(sample.embedder) && finiteNonNegative(sample.backing);
export const isolateAccounted = sample => sample.used + sample.embedder + sample.backing;
// RSS is sampled from /proc of the workerd isolate process, outside the inspector, so it can move while a request holds the isolate. A sample is valid only as a positive finite byte count.
export const validRssSample = sample => !!sample && Number.isFinite(sample.rss) && sample.rss > 0;
export function validateRoundRss(roundSamples, rounds) {
  const problems = [];
  if (!Array.isArray(roundSamples) || roundSamples.length !== rounds) return ['expected RSS samples of ' + rounds + ' rounds, got ' + (Array.isArray(roundSamples) ? roundSamples.length : 'none')];
  roundSamples.forEach((samples, round) => {
    const list = Array.isArray(samples) ? samples : [];
    if (!list.some(validRssSample)) problems.push('round ' + round + ' has no valid RSS sample');
    if (list.some(sample => sample && !validRssSample(sample))) problems.push('round ' + round + ' has an invalid RSS sample');
  });
  return problems;
}
// A heap snapshot is valid only with a positive node count and a positive retained self-size. Snapshot retained size is after the GC the snapshot forces; it is not a peak.
export function validateSnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') return ['no heap snapshot'];
  const problems = [];
  if (!Number.isFinite(snapshot.nodes) || !(snapshot.nodes > 0)) problems.push('the heap snapshot has no positive node count');
  if (!Number.isFinite(snapshot.retainedBytes) || !(snapshot.retainedBytes > 0)) problems.push('the heap snapshot has no positive retained self-size');
  return problems;
}
// Sampling-profile samples (allocation events with size, nodeId, ordinal) are an in-request timeline of allocation volume, not live heap. A profiled run needs at least one sample with a positive size.
export function validateAllocationSamples(samples) {
  if (!Array.isArray(samples) || samples.length === 0) return ['the sampling profile has no allocation samples'];
  if (samples.some(sample => !sample || !Number.isFinite(sample.size) || !(sample.size > 0) || !Number.isFinite(sample.ordinal))) return ['the sampling profile has a malformed allocation sample'];
  return [];
}
// roundSamples[i] is the list of samples taken during round i (null for a call that returned nothing). Every round needs at least one valid sample and no invalid one.
export function validateRoundSamples(roundSamples, rounds) {
  const problems = [];
  if (!Array.isArray(roundSamples) || roundSamples.length !== rounds) return ['expected samples of ' + rounds + ' rounds, got ' + (Array.isArray(roundSamples) ? roundSamples.length : 'none')];
  roundSamples.forEach((samples, round) => {
    const list = Array.isArray(samples) ? samples : [];
    if (!list.some(validSample)) problems.push('round ' + round + ' has no valid heap sample');
    if (list.some(sample => sample && !validSample(sample))) problems.push('round ' + round + ' has an invalid heap sample');
  });
  return problems;
}
// Every response must be a 200 that parsed and passed the oracle (result.problems is the oracle's list); a rejected request (status 'error') is a failure, never a skipped row.
// Per route, the ids hash and the cast hash must be one value across every round and copy.
export function validateResults(results, expectedCount) {
  const problems = [];
  if (!Array.isArray(results) || results.length !== expectedCount) problems.push('expected ' + expectedCount + ' responses, got ' + (Array.isArray(results) ? results.length : 'none'));
  for (const result of results || []) {
    if (!result || result.status !== 200) problems.push((result?.route || '?') + ': status ' + result?.status + (result?.error ? ' (' + result.error + ')' : ''));
    else if (!result.parsed) problems.push(result.route + ': body is not JSON');
    else if (!Array.isArray(result.problems)) problems.push(result.route + ': the response was not oracle-checked');
    else problems.push(...result.problems);
  }
  const hashes = new Map();
  for (const result of results || []) if (result && result.status === 200 && result.parsed) {
    const entry = hashes.get(result.route) || {ids: new Set(), cast: new Set()};
    entry.ids.add(result.idsHash); entry.cast.add(result.castHash); hashes.set(result.route, entry);
  }
  for (const [route, entry] of hashes) {
    if (entry.ids.size !== 1) problems.push(route + ': the ids hash is not stable across responses (' + [...entry.ids].join(',') + ')');
    if (entry.cast.size !== 1) problems.push(route + ': the cast hash is not stable across responses (' + [...entry.cast].join(',') + ')');
  }
  return problems;
}

// The oracle of a fixture (oracle.json written by the cohort case). `control` is the four-person cohort and is positively identified by its kind; a fan-out kind must carry stats and the exact
// canonical cast of every cohort Film c0..c1099. A missing, truncated or unrecognized oracle is a problem, never a skipped comparison.
export const FIXTURE_KINDS = ['control', 'e6', 'dense50'];
export const COHORT_FILMS = 1100;
const nonEmpty = value => typeof value === 'string' && value.length > 0;
const validCredit = credit => !!credit && nonEmpty(credit.id) && nonEmpty(credit.name) && nonEmpty(credit.holder) && nonEmpty(credit.original);
export function validateOracle(fixture) {
  if (!fixture || typeof fixture !== 'object') return ['the oracle is missing or not an object'];
  if (!FIXTURE_KINDS.includes(fixture.kind)) return ['unrecognized fixture kind ' + JSON.stringify(fixture.kind)];
  if (fixture.kind === 'control') return fixture.canonical || fixture.stats ? ['a control oracle must not carry fan-out stats or a canonical cast'] : [];
  const problems = [];
  const stats = fixture.stats;
  if (!stats || stats.kind !== fixture.kind) problems.push('the fan-out stats are missing or of another kind');
  else {
    if (stats.films !== COHORT_FILMS) problems.push('stats.films must be ' + COHORT_FILMS + ', got ' + stats.films);
    for (const key of ['creditRows', 'directorCredits', 'actorCredits', 'uniqueHolders']) if (!positiveInteger(stats[key])) problems.push('stats.' + key + ' is not a positive integer');
    if (stats.directorCredits + stats.actorCredits !== stats.creditRows) problems.push('stats director + actor credits do not add up to creditRows');
  }
  const canonical = fixture.canonical;
  if (!canonical || typeof canonical !== 'object') return [...problems, 'the canonical oracle is missing'];
  const keys = Object.keys(canonical);
  if (keys.length !== COHORT_FILMS) problems.push('the canonical oracle holds ' + keys.length + ' Films, expected ' + COHORT_FILMS);
  let directors = 0, actors = 0, bad = 0, first = null;
  const holders = new Set();
  for (let i = 0; i < COHORT_FILMS; i++) {
    const cast = canonical['c' + i];
    const ok = !!cast && Array.isArray(cast.directors) && Array.isArray(cast.actors) && cast.directors.length >= 1 && cast.directors.every(validCredit) && cast.actors.every(validCredit);
    if (!ok) {bad++; first ??= 'c' + i; continue;}
    directors += cast.directors.length; actors += cast.actors.length;
    for (const credit of [...cast.directors, ...cast.actors]) holders.add(credit.holder);
  }
  if (bad) problems.push(bad + ' canonical oracle entries are missing or malformed, the first is ' + first);
  else if (stats && stats.kind === fixture.kind && (directors !== stats.directorCredits || actors !== stats.actorCredits || holders.size !== stats.uniqueHolders)) problems.push('the canonical oracle (' + directors + ' directors, ' + actors + ' actors, ' + holders.size + ' holders) disagrees with its stats');
  return problems;
}
// counts: what the prepared local D1 holds for the cohort Films, {credits, directors, actors, holders}; stats: the oracle's. Only a fan-out fixture has stats to compare.
export function validateFixtureCounts(fixture, counts) {
  if (!fixture || fixture.kind === 'control') return [];
  const s = fixture.stats || {};
  if (!counts) return ['no local D1 counts for the fixture'];
  const problems = [];
  if (counts.credits !== s.creditRows) problems.push('local D1 holds ' + counts.credits + ' cohort credit rows, the fixture stats say ' + s.creditRows);
  if (counts.directors !== s.directorCredits) problems.push('local D1 holds ' + counts.directors + ' director credits, the stats say ' + s.directorCredits);
  if (counts.actors !== s.actorCredits) problems.push('local D1 holds ' + counts.actors + ' actor credits, the stats say ' + s.actorCredits);
  if (counts.holders !== s.uniqueHolders) problems.push('local D1 holds ' + counts.holders + ' distinct holders, the stats say ' + s.uniqueHolders);
  return problems;
}
// A profile is valid only with a positive finite attributed total, and with the call-site bucket and the origin table non-empty.
export function validateProfile(attribution) {
  if (!attribution || typeof attribution !== 'object') return ['no allocation profile'];
  const problems = [];
  if (!Number.isFinite(attribution.sampledAllocatedMiB) || !(attribution.sampledAllocatedMiB > 0)) problems.push('the profile attributes no positive finite allocation');
  for (const key of ['byPhase', 'byOrigin', 'topSelfFunctions']) if (!Array.isArray(attribution[key]) || attribution[key].length === 0) problems.push('the profile has an empty ' + key);
  return problems;
}
// A CDP answer is an error when it carries `__cdpError`; a method that must succeed returns a list of problems.
export const cdpFailure = (method, answer) => answer === null || answer === undefined ? [method + ' did not answer'] : answer.__cdpError ? [method + ' failed: ' + JSON.stringify(answer.__cdpError).slice(0, 200)] : [];
