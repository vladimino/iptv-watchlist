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
// A heap sample is valid only when both figures are finite and positive and the committed size is not below the used size.
export const validSample = sample => !!sample && Number.isFinite(sample.used) && Number.isFinite(sample.total) && sample.used > 0 && sample.total > 0 && sample.total >= sample.used;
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
