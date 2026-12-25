// AIR-889 (ADR 0245 node P9). Read-only INTERIM parity of the legacy prediction authority against the shadow tables, by canonical `film.id`.
// Independent of the P8 writer: it does not read the shadow artifact, the P8 loader or the P4 reconciler output as proof. It maps legacy keys with its own SQL rule and compares
// version ids, payload bytes (recomputed SHA-256), fingerprint generations and control records directly. SELECT only: `selectClient` refuses anything else before it is sent.
// Informational: the legacy authority keeps writing, so this is not a cutover proof (P11 needs a fenced final parity).
import fs from 'node:fs';
import {pathToFileURL} from 'node:url';
import {canonicalJson} from '../src/catalog-enrichment-plan.js';
import {sha256Hex} from '../src/sha256-sync.js';
import {decodeQueueDocument, QUEUE_PREFIX} from '../src/prediction-d1.js';

export const PRODUCTION_DATABASE_ID = '3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb';

export function assertSelectOnly(sql) {
  const bare = String(sql).replace(/'(?:[^']|'')*'/g, "''");
  if (!/^\s*(select|with)\b/i.test(bare) || bare.includes(';') || /\b(insert|update|delete|drop|alter|create|attach|pragma|replace\s+into|vacuum)\b/i.test(bare)) throw new Error('not_select_only');
  return sql;
}

export function selectClient({accountId, apiToken, databaseId = PRODUCTION_DATABASE_ID, fetchImpl = fetch}) {
  const stats = {queries: 0, rowsRead: 0, rowsWritten: 0};
  const query = async sql => {
    assertSelectOnly(sql);
    stats.queries++;
    const response = await fetchImpl('https://api.cloudflare.com/client/v4/accounts/' + accountId + '/d1/database/' + databaseId + '/query', {method: 'POST', headers: {Authorization: 'Bearer ' + apiToken, 'Content-Type': 'application/json'}, body: JSON.stringify({sql})});
    const body = await response.json();
    if (!body.success) throw new Error('d1_query_failed HTTP ' + response.status + ' ' + JSON.stringify(body.errors));
    stats.rowsRead += body.result[0].meta?.rows_read || 0;
    stats.rowsWritten += body.result[0].meta?.rows_written || 0;
    return body.result[0].results;
  };
  return {query, stats};
}

const literal = value => typeof value === 'number' ? String(value) : "'" + String(value).replaceAll("'", "''") + "'";
// Keyset pages over a unique key; `keys` must be selected under their own names.
async function paged(query, {columns, from, where, keys, size = 2000}) {
  const out = [];
  let last = null;
  for (;;) {
    const clauses = [where, last && '(' + keys.join(',') + ')>(' + keys.map(k => literal(last[k])).join(',') + ')'].filter(Boolean);
    const rows = await query('SELECT ' + columns + ' FROM ' + from + (clauses.length ? ' WHERE ' + clauses.join(' AND ') : '') + ' ORDER BY ' + keys.join(',') + ' LIMIT ' + size);
    out.push(...rows);
    if (rows.length < size) return out;
    last = rows.at(-1);
  }
}

export const HIGH_WATER_SQL = `SELECT (SELECT version FROM schema_contract WHERE id=1) AS schemaVersion,
 (SELECT mode||'/'||generation||'/'||queue_generation||'/'||profile_generation FROM prediction_domain_authority WHERE id=1) AS authority,
 (SELECT state||'/active='||journal_active||'/activated='||activated_seq||'/fence='||fence_epoch||'/newCommits='||new_commits FROM prediction_migration_control WHERE id=1) AS control,
 (SELECT max(seq) FROM prediction_change_journal) AS journalSeq,
 (SELECT applied_seq||'/'||last_commit_id FROM prediction_shadow_ack) AS ack,
 (SELECT revision FROM prediction_recovery_revision WHERE id=1) AS recoveryRevision,
 (SELECT count(*) FROM prediction_pointer) AS legacyPointers, (SELECT max(updated_at) FROM prediction_pointer) AS legacyPointerMax,
 (SELECT count(*) FROM prediction_fingerprint) AS legacyFingerprints, (SELECT count(*) FROM prediction_lineage) AS legacyLineage,
 (SELECT count(*) FROM film_prediction_pointer) AS shadowPointers, (SELECT count(*) FROM film_prediction_version) AS shadowVersions,
 (SELECT count(*) FROM film_prediction_fingerprint_generation) AS shadowGenerations, (SELECT count(*) FROM film_prediction_retry) AS shadowRetry`;

// The rows the identity rule reads; the P11 final parity reads them again to prove they did not move.
export async function readIdentityRows(query) {
  return {
    externalIds: await paged(query, {columns: 'film_id,scheme,value,conflicting', from: 'film_external_id', where: "trusted=1 AND scheme IN ('tmdb','letterboxd')", keys: ['film_id', 'scheme', 'value'], size: 5000}),
    redirects: await query('SELECT from_id,to_film_id FROM film_redirect LIMIT 5000'),
    lidFilms: await query("SELECT id FROM film WHERE id IN (SELECT 'film:'||film_id FROM prediction_pointer WHERE film_id NOT LIKE 'tmdb!_%' ESCAPE '!')"),
  };
}

export async function readSnapshot(query) {
  const before = (await query(HIGH_WATER_SQL))[0];
  const data = {
    pointers: await paged(query, {columns: '*', from: 'prediction_pointer', keys: ['film_id']}),
    fingerprints: await paged(query, {columns: '*', from: 'prediction_fingerprint', keys: ['film_id']}),
    lineage: await paged(query, {columns: '*', from: 'prediction_lineage', keys: ['film_id', 'replaced_at']}),
    queueChunks: await query('SELECT seq,chunk_text FROM prediction_queue ORDER BY seq LIMIT 1000'),
    ...await readIdentityRows(query),
    shadowPointers: await paged(query, {columns: '*', from: 'film_prediction_pointer', keys: ['film_id']}),
    shadowVersions: await paged(query, {columns: '*', from: 'film_prediction_version', keys: ['film_id', 'version_id'], size: 500}),
    shadowGenerations: await paged(query, {columns: 'film_id,generation_event_id,fingerprint_hash,schema_version,prompt_version,origin,produced,generated_at,invalidated_at', from: 'film_prediction_fingerprint_generation', keys: ['film_id', 'generation_event_id'], size: 1000}),
    shadowContents: await paged(query, {columns: 'film_id,fingerprint_hash,features_json,content_sha256', from: 'film_prediction_fingerprint', keys: ['film_id', 'fingerprint_hash'], size: 1000}),
    shadowLineage: await query('SELECT film_id,version_id,reason FROM film_prediction_lineage LIMIT 5000'),
    reconciliation: await paged(query, {columns: 'film_id,historical_key,version_ref,kind,content_hash,classification,reason,version_id,generation_event_id', from: 'film_prediction_reconciliation', keys: ['film_id', 'historical_key', 'version_ref'], size: 2000}),
    // Only the effective (highest decision_seq) appended decision of each source; capped like the other unpaged reads, the final gate refuses a full page.
    shadowDecisions: await query('SELECT d.film_id,d.historical_key,d.version_ref,d.classification FROM film_prediction_reconciliation_decision d WHERE d.decision_seq=(SELECT MAX(x.decision_seq) FROM film_prediction_reconciliation_decision x WHERE x.film_id=d.film_id AND x.historical_key=d.historical_key AND x.version_ref=d.version_ref) LIMIT 5000'),
    shadowRetry: await paged(query, {columns: '*', from: 'film_prediction_retry', keys: ['film_id']}),
    recoveryIntents: await paged(query, {columns: 'cohort_id,canonical_film_id,film_id,state,expires_at,prediction_token', from: 'prediction_recovery_intent', keys: ['cohort_id', 'canonical_film_id']}),
    shadowCounts: (await query('SELECT (SELECT count(*) FROM film_prediction_assessment) AS assessments,(SELECT count(*) FROM film_prediction_basis) AS basis,(SELECT count(*) FROM prediction_profile_record) AS profileRecords,(SELECT count(*) FROM film_prediction_reconciliation_decision) AS decisions'))[0],
    journalAfterAck: await query('SELECT j.seq,j.commit_id,j.family,c.event_count,c.writer FROM prediction_change_journal j JOIN prediction_change_commit c ON c.commit_id=j.commit_id WHERE j.seq>(SELECT applied_seq FROM prediction_shadow_ack) ORDER BY j.seq LIMIT 500'),
  };
  const after = (await query(HIGH_WATER_SQL))[0];
  return {before, after, data};
}

const parseObject = text => { try { const v = JSON.parse(text); return v && typeof v === 'object' ? v : {}; } catch { return {}; } };
const canon = value => canonicalJson(value ?? null);
const digestOfSet = list => sha256Hex([...list].sort().join('\n'));
const groupBy = (rows, key) => rows.reduce((map, row) => map.set(key(row), [...(map.get(key(row)) || []), row]), new Map());

// Independent identity rule: `tmdb_<n>` is the trusted TMDB movie claim; any other key is the trusted Letterboxd claim, else the Film row `film:<key>`. Redirects are followed.
export function identityMapper({externalIds, redirects, lidFilms}) {
  const claims = groupBy(externalIds.filter(r => !r.conflicting), r => r.scheme + '|' + r.value);
  const next = new Map(redirects.map(r => [r.from_id, r.to_film_id]));
  const own = new Set(lidFilms.map(r => r.id));
  const follow = id => { const seen = new Set(); while (next.has(id) && !seen.has(id)) { seen.add(id); id = next.get(id); } return id; };
  return key => {
    const tmdb = /^tmdb_(\d+)$/.exec(key);
    let ids = (claims.get(tmdb ? 'tmdb|' + tmdb[1] : 'letterboxd|' + key) || []).map(r => follow(r.film_id));
    if (!ids.length && !tmdb && own.has('film:' + key)) ids = [follow('film:' + key)];
    const unique = [...new Set(ids)];
    return unique.length === 1 ? {filmId: unique[0]} : {filmId: null, problem: unique.length ? 'ambiguous' : 'unmapped'};
  };
}

export function retriesOf(queueChunks) {
  if (!queueChunks.length) return null;
  const text = queueChunks.map(r => r.chunk_text).join('');
  return decodeQueueDocument(JSON.parse(text.startsWith(QUEUE_PREFIX) ? text.slice(QUEUE_PREFIX.length) : text))?.retries || {};
}

export function compareParity(data) {
  const classes = new Map();
  const note = (name, item) => classes.set(name, [...(classes.get(name) || []), item]);
  const map = identityMapper(data);
  const fingerprints = new Map(data.fingerprints.map(r => [r.film_id, r]));
  const lineage = groupBy(data.lineage, r => r.film_id);
  const pointers = new Map(data.pointers.map(r => [r.film_id, r]));
  const keys = [...new Set([...pointers.keys(), ...fingerprints.keys(), ...lineage.keys()])].sort();
  const films = new Map();
  for (const key of keys) {
    const found = map(key);
    if (!found.filmId) { note('identity_' + found.problem, key); continue; }
    films.set(found.filmId, [...(films.get(found.filmId) || []), key]);
  }
  const shadowPointer = new Map(data.shadowPointers.map(r => [r.film_id, r]));
  const versions = new Map(data.shadowVersions.map(r => [r.film_id + '|' + r.version_id, r]));
  const generations = new Map(data.shadowGenerations.map(r => [r.film_id + '|' + r.generation_event_id, r]));
  const contents = new Map(data.shadowContents.map(r => [r.film_id + '|' + r.fingerprint_hash, r]));
  const reconciled = new Set(data.reconciliation.map(r => r.film_id + '|' + r.historical_key + '|' + r.kind + '|' + r.content_hash));
  // Legacy rows that are internally inconsistent are reported apart from shadow differences.
  // A lineage row's display carries `replacedAt` on top of the body it displaced.
  for (const row of data.pointers) if (sha256Hex(canonicalJson(parseObject(row.display_json))) !== row.content_sha256) note('legacy_pointer_display_is_not_the_body', row.film_id);
  for (const row of data.lineage) { const {replacedAt: _, ...body} = parseObject(row.display_json); if (sha256Hex(canonicalJson(body)) !== row.content_sha256) note('legacy_lineage_display_is_not_the_body', row.film_id + '|' + row.replaced_at); }

  const versionRefs = [], generationRefs = [], excluded = [], covered = [];
  let legacyVersions = 0, shadowedVersions = 0;
  for (const [filmId, filmKeys] of films) {
    const refs = filmKeys.flatMap(key => [pointers.get(key), ...(lineage.get(key) || [])].filter(Boolean).map(row => ({key, id: row.content_sha256, current: row === pointers.get(key)})));
    legacyVersions += new Set(refs.map(r => r.id)).size;
    const shadow = shadowPointer.get(filmId);
    if (!shadow) {
      excluded.push({filmId, keys: filmKeys});
      if (data.shadowVersions.some(v => v.film_id === filmId)) note('versions_without_pointer', filmId);
      continue;
    }
    covered.push(filmId);
    if (filmKeys.length > 1) note('multi_key_film', filmId);
    for (const id of new Set(refs.map(r => r.id))) {
      if (versions.has(filmId + '|' + id)) { shadowedVersions++; versionRefs.push(filmId + '|' + id); } else note('missing_version', filmId + '|' + id);
    }
    for (const ref of refs) if (!reconciled.has(filmId + '|' + ref.key + '|prediction|' + ref.id)) note('missing_reconciliation_record', filmId + '|' + ref.key + '|' + ref.id);
    if (shadow.state !== 'present') { note('conflict_pointer', filmId); continue; }
    const version = versions.get(filmId + '|' + shadow.version_id);
    const source = refs.find(r => r.current && r.id === shadow.version_id);
    if (!source) { note(refs.some(r => r.id === shadow.version_id) ? 'wrong_current_is_legacy_lineage' : 'wrong_current_unknown_to_legacy', filmId); continue; }
    const legacy = pointers.get(source.key);
    const payload = parseObject(version.payload_json);
    if (canon(payload) !== canon(parseObject(legacy.display_json)) || sha256Hex(canonicalJson(payload)) !== version.version_id || version.payload_sha256 !== version.version_id) note('wrong_payload', filmId);
    for (const [column, expected] of [['predicted_rating', legacy.predicted_rating], ['profile_version', legacy.taste_profile_version], ['profile_hash', legacy.taste_profile_hash], ['prediction_prompt_version', legacy.prediction_prompt_version], ['bound_fingerprint_hash', legacy.fingerprint_hash], ['probability_4plus', payload.probability4Plus], ['confidence', payload.confidence]]) if (version[column] !== expected) note('wrong_version_column_' + column, filmId);
    // the current fingerprint occurrence of the chosen holder
    const fp = fingerprints.get(source.key);
    const generation = generations.get(filmId + '|' + shadow.current_fingerprint_generation_id);
    if (!fp || !generation) { note('missing_current_fingerprint', filmId); continue; }
    if (shadow.current_fingerprint_generation_id !== version.bound_fingerprint_generation_id) note('current_generation_is_not_the_bound_one', filmId);
    for (const [column, expected] of [['fingerprint_hash', fp.fingerprint_hash], ['schema_version', fp.schema_version], ['prompt_version', fp.prompt_version], ['generated_at', fp.generated_at], ['invalidated_at', fp.invalidated_at]]) if ((generation[column] ?? null) !== (expected ?? null)) note('wrong_generation_' + column, filmId);
    const content = contents.get(filmId + '|' + generation.fingerprint_hash);
    if (!content) note('missing_fingerprint_content', filmId);
    else {
      if (content.content_sha256 !== fp.content_sha256) note('wrong_fingerprint_body_digest', filmId);
      if (sha256Hex(content.features_json) !== content.content_sha256) note('fingerprint_content_digest_broken', filmId);
      const body = parseObject(content.features_json), features = parseObject(fp.features_json);
      for (const field of ['plotMechanics', 'moodLabels', 'execution']) if (canon(body[field]) !== canon(features[field])) note('wrong_fingerprint_' + field, filmId);
    }
    generationRefs.push(filmId + '|' + generation.fingerprint_hash + '|' + generation.generated_at);
  }
  for (const pointer of data.shadowPointers) if (!films.has(pointer.film_id)) note('extra_shadow_pointer', pointer.film_id);
  const legacyRefs = new Set([...films].flatMap(([filmId, filmKeys]) => filmKeys.flatMap(key => [pointers.get(key), ...(lineage.get(key) || [])].filter(Boolean).map(r => filmId + '|' + r.content_sha256))));
  for (const id of versions.keys()) if (!legacyRefs.has(id)) note('extra_shadow_version', id);

  // Excluded Films: classified by the facts D1 can show. The body-level cause needs the immutable R2 objects and is not decided here.
  const exclusion = {};
  for (const {keys: filmKeys} of excluded) {
    const hasLineage = filmKeys.some(key => (lineage.get(key) || []).some(r => r.fingerprint_hash !== fingerprints.get(key)?.fingerprint_hash));
    const produced = filmKeys.map(key => parseObject(fingerprints.get(key)?.features_json).produced ?? null);
    const profile = Math.max(...filmKeys.map(key => pointers.get(key)?.taste_profile_version ?? 0));
    const name = hasLineage ? 'lineage_with_another_fingerprint' : produced.includes(null) ? 'fingerprint_without_generation_provenance_profile_v' + profile : 'other_profile_v' + profile;
    exclusion[name] = (exclusion[name] || 0) + 1;
  }
  const tally = (rows, of) => rows.reduce((out, row) => (out[of(row)] = (out[of(row)] || 0) + 1, out), {});

  // Retry and hold records: the legacy side is the queue document.
  const retries = retriesOf(data.queueChunks);
  const shadowRetry = new Map(data.shadowRetry.map(r => [r.film_id, r]));
  const retry = {legacy: retries ? Object.keys(retries).length : null, shadow: shadowRetry.size, equalControlFields: 0};
  const wantedRetry = new Map();
  for (const [key, record] of Object.entries(retries || {})) {
    const found = map(key);
    if (!found.filmId) note('retry_identity_' + found.problem, key);
    else wantedRetry.set(found.filmId, [...(wantedRetry.get(found.filmId) || []), record]);
  }
  for (const [filmId, records] of wantedRetry) {
    const stored = shadowRetry.get(filmId), record = records[0];
    if (records.some(r => canon(r) !== canon(record))) note('retry_spellings_disagree', filmId);
    if (!stored) { note('missing_retry', filmId); continue; }
    // the queue keeps `retryAt` in epoch milliseconds and the summary under `validation`
    const retryAt = typeof record.retryAt === 'number' ? new Date(record.retryAt).toISOString() : record.retryAt;
    const differs = [['attempts', record.attempts], ['retry_at', retryAt], ['failed_at', record.failedAt], ['kind', record.kind], ['last_run_id', record.lastRunId]].filter(([column, value]) => (value ?? null) !== (stored[column] ?? null)).map(([column]) => column);
    if (differs.length) note('wrong_retry_' + differs.join('+'), filmId); else retry.equalControlFields++;
    const summary = record.validationSummary ?? record.validation ?? null;
    if (canon(summary) !== canon(stored.validation_summary_json == null ? null : parseObject(stored.validation_summary_json))) note(stored.validation_summary_json == null ? 'missing_retry_validation_summary' : 'wrong_retry_validation_summary', filmId);
  }
  for (const filmId of shadowRetry.keys()) if (!wantedRetry.has(filmId)) note('extra_retry', filmId);

  // Recovery intents live in the one existing family, keyed by the canonical Film: check the key mapping, not a copy.
  for (const intent of data.recoveryIntents) if (intent.film_id != null && map(intent.film_id).filmId !== intent.canonical_film_id) note('recovery_key_maps_elsewhere', intent.cohort_id + '|' + intent.film_id);
  const active = data.recoveryIntents.filter(i => i.state === 'active');

  return {
    inventory: {legacyKeys: keys.length, legacyFilms: films.size, coveredFilms: covered.length, excludedFilms: excluded.length, legacyVersions, shadowedVersionsOfCoveredFilms: shadowedVersions, shadowPointers: data.shadowPointers.length, shadowVersions: data.shadowVersions.length, shadowGenerations: data.shadowGenerations.length},
    excludedByObservableCause: exclusion,
    excludedKeys: excluded.reduce((n, f) => n + f.keys.length, 0),
    pointerStates: tally(data.shadowPointers, r => r.state),
    generationProvenance: tally(data.shadowGenerations, r => r.origin + '/' + r.produced),
    shadowLineage: tally(data.shadowLineage, r => r.reason),
    reconciliation: tally(data.reconciliation, r => r.kind + '/' + r.classification + '/' + r.reason),
    retry,
    recovery: {intents: data.recoveryIntents.length, byState: tally(data.recoveryIntents, r => r.state), activeExpired: active.filter(i => Date.parse(i.expires_at) < Date.now()).length, canonicalOnly: data.recoveryIntents.filter(i => i.film_id == null).length},
    shadowCounts: data.shadowCounts,
    shadowVersionsWithAssessmentInPayload: data.shadowVersions.filter(v => parseObject(v.payload_json).confidenceAssessment !== undefined).length,
    journalAfterAck: data.journalAfterAck,
    differences: Object.fromEntries([...classes].sort().map(([name, items]) => [name, {count: items.length, digest: digestOfSet(items), sample: items.slice(0, 5)}])),
    digests: {coveredFilms: digestOfSet(covered), excludedFilms: digestOfSet(excluded.map(f => f.filmId)), matchedVersions: digestOfSet(versionRefs), matchedCurrentGenerations: digestOfSet(generationRefs)},
  };
}

async function main() {
  const accountId = process.env.D1_BACKFILL_ACCOUNT_ID, apiToken = process.env.D1_BACKFILL_API_TOKEN;
  if (!accountId || !apiToken) throw new Error('D1_BACKFILL_ACCOUNT_ID and D1_BACKFILL_API_TOKEN are required');
  const {query, stats} = selectClient({accountId, apiToken});
  const startedAt = new Date().toISOString();
  const {before, after, data} = await readSnapshot(query);
  const report = {kind: 'prediction_p9_interim_parity', databaseId: PRODUCTION_DATABASE_ID, startedAt, finishedAt: new Date().toISOString(), before, after, stable: canon(before) === canon(after), cutoverProof: false, ...compareParity(data), queries: stats};
  const out = process.argv[2];
  if (out) fs.writeFileSync(out, JSON.stringify(report, null, 1) + '\n');
  console.log(JSON.stringify(report, null, 1));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
