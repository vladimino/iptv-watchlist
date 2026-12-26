// ADR 0245 decision 16 (node P11): the producer of the FINAL parity result `{done, digest, bound}` that completion() of the P18 contract consumes. Read-only: every statement passes the P9 SELECT-only guard.
// It reuses the independent P9 comparator (legacy keys mapped by its own rule, hashes recomputed) and adds what a gate needs and an interim report does not:
// zero unaccounted legacy versions and fingerprints, lineage for every non-current version, a fenced closing state that did not move while reading, and no truncated read.
// `done` is true only when nothing is left; a false result still carries the classes that block. It writes nothing and flips nothing. Not part of the Worker bundle.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import * as MC from '../src/prediction-migration-control.js';
import {canonicalJson} from '../src/catalog-enrichment-plan.js';
import {sha256Hex} from '../src/sha256-sync.js';
import {assertSelectOnly, readSnapshot, compareParity, identityMapper, readIdentityRows, PRODUCTION_DATABASE_ID} from './prediction-shadow-interim-parity.mjs';
import {createHttpD1Env} from './events-d1-http-env.mjs';
import {readTarget} from './d1-adapter.mjs';

// The unpaged reads of the P9 snapshot carry a LIMIT; a full one may be cut short and must not certify anything.
export const SNAPSHOT_CAPS = Object.freeze({queueChunks: 1000, redirects: 5000, shadowLineage: 5000, shadowDecisions: 5000});

export function readOnlyDb(db) {
  return {prepare: sql => db.prepare(assertSelectOnly(sql)), batch: statements => db.batch(statements)};
}

const identityOf = rows => canonicalJson(['externalIds', 'redirects', 'lidFilms'].map(name => rows[name].map(canonicalJson).sort()));
const digestOfSet = list => sha256Hex([...list].sort().join('\n'));

// Pure judgement over the snapshot data: every difference class of the P9 comparator, plus the accounting rules.
export function judge(data) {
  const base = compareParity(data);
  const found = new Map();
  const note = (name, item) => found.set(name, [...(found.get(name) || []), item]);
  // multi_key_film is information; a conflict pointer is an accepted outcome (ADR 0245 decision 9) and is checked below. The comparator's missing_version does not know
  // the accepted `unproven` outcome, so the gate judges that class itself below.
  for (const [name, value] of Object.entries(base.differences)) if (!['multi_key_film', 'conflict_pointer', 'missing_version'].includes(name)) found.set(name, {count: value.count, digest: value.digest, sample: value.sample});

  const map = identityMapper(data);
  const versions = new Set(data.shadowVersions.map(r => r.film_id + '|' + r.version_id));
  const lineage = new Set(data.shadowLineage.map(r => r.film_id + '|' + r.version_id));
  const pointers = new Map(data.shadowPointers.map(r => [r.film_id, r]));
  const contents = new Map(data.shadowContents.map(r => [r.film_id + '|' + r.fingerprint_hash, r]));
  // Every legacy fingerprint, chosen or not: the occurrence must agree in all the columns the legacy row holds.
  const occurrence = (filmId, r) => canonicalJson([filmId, r.fingerprint_hash, r.generated_at ?? null, r.schema_version ?? null, r.prompt_version ?? null, r.invalidated_at ?? null]);
  const occurrences = new Set(data.shadowGenerations.map(r => occurrence(r.film_id, r)));
  // Only an `unproven` row accounts for something that was not imported: a `chosen_current` or `lineage` claim without its relational row is a loss.
  // The effective classification of a source is its latest appended decision, else its first observation (0085); a non-unproven first observation stays a claim.
  const sourceOf = r => canonicalJson([r.film_id, r.historical_key, r.version_ref]);
  const decided = new Map(data.shadowDecisions.map(r => [sourceOf(r), r.classification]));
  const effective = r => decided.get(sourceOf(r)) ?? r.classification;
  const evidenceOf = r => r.film_id + '|' + r.historical_key + '|' + r.kind + '|' + r.content_hash;
  const records = new Set(data.reconciliation.filter(r => effective(r) === 'unproven').map(evidenceOf));
  const claimed = new Set(data.reconciliation.filter(r => r.classification !== 'unproven' || effective(r) !== 'unproven').map(evidenceOf));

  const films = new Set(data.shadowPointers.map(r => r.film_id));
  const unprovenVersions = [], notCarried = new Set(), missing = new Set();
  for (const [current, row] of [...data.pointers.map(r => [true, r]), ...data.lineage.map(r => [false, r])]) {
    const {filmId} = map(row.film_id);
    if (!filmId) continue; // reported by the comparator as identity_*
    films.add(filmId);
    const id = filmId + '|' + row.content_sha256;
    if (versions.has(id)) continue;
    // excluded from the relational store only with its own evidence row (ADR 0245: chosen + lineage + unproven, zero unaccounted)
    const record = filmId + '|' + row.film_id + '|prediction|' + row.content_sha256;
    if (!records.has(record)) note('unaccounted_version', id);
    else unprovenVersions.push(id);
    // In a Film with a shadow pointer an absent version is excused only when every holder of it says `unproven` and none claims it was carried.
    if (pointers.has(filmId) && (!records.has(record) || claimed.has(record))) missing.add(id);
    if (current && !pointers.has(filmId)) notCarried.add(filmId);
  }
  for (const id of missing) note('missing_version', id);
  for (const row of data.fingerprints) {
    const {filmId} = map(row.film_id);
    if (!filmId) { note('identity_unmapped_fingerprint', row.film_id); continue; }
    films.add(filmId);
    const imported = occurrences.has(occurrence(filmId, row)) && contents.get(filmId + '|' + row.fingerprint_hash)?.content_sha256 === row.content_sha256;
    if (!imported && !records.has(filmId + '|' + row.film_id + '|fingerprint|' + row.fingerprint_hash)) note('unaccounted_fingerprint', filmId + '|' + row.film_id);
  }
  for (const id of versions) {
    const filmId = id.slice(0, id.lastIndexOf('|'));
    const pointer = pointers.get(filmId);
    if (pointer?.state === 'present' && id === filmId + '|' + pointer.version_id) continue;
    if (!lineage.has(id)) note('version_neither_current_nor_lineage', id);
  }
  for (const [name, cap] of Object.entries(SNAPSHOT_CAPS)) if (data[name].length >= cap) note('truncated_read', name);

  const differences = Object.fromEntries([...found].sort(([a], [b]) => a.localeCompare(b)).map(([name, value]) => [name, Array.isArray(value) ? {count: value.length, digest: digestOfSet(value), sample: value.slice(0, 5)} : value]));
  return {
    differences,
    films: [...films].sort(),
    accounting: {unprovenVersions: unprovenVersions.length, filmsWithoutCurrentAfterCutover: notCarried.size, conflictPointers: data.shadowPointers.filter(r => r.state !== 'present').length},
    inventory: base.inventory,
    digests: {...base.digests, unprovenVersions: digestOfSet(unprovenVersions)},
  };
}

// The identity read-set exactly as completion() rebuilds it from the same Film list.
async function bindingOf(db, films) {
  const chunks = [];
  for (let i = 0; i < films.length; i += MC.MAX_ADDRESSED_FILMS) chunks.push(films.slice(i, i + MC.MAX_ADDRESSED_FILMS));
  const control = await MC.readControl(db, {films: chunks[0] || []});
  control.identityChunks = [];
  for (const chunk of chunks.slice(1)) control.identityChunks.push(await MC.readIdentity(db, chunk));
  return {control, bound: MC.parityBinding(control)};
}

// Returns the `finalParity` of completion() plus `films` and `identityScope`, which the same call must receive.
export async function finalParity(rawDb) {
  const db = readOnlyDb(rawDb);
  const query = async sql => (await db.prepare(sql).all()).results || [];
  const openedOn = await MC.readControl(db);
  const {before, after, data} = await readSnapshot(query);
  const result = judge(data);
  const {control, bound} = await bindingOf(db, result.films);
  // `bound` certifies the identity facts as they are now; the Films above were mapped from the snapshot's.
  const identityMoved = identityOf(await readIdentityRows(query)) !== identityOf(data);
  const blockers = [];
  if (control.state !== 'fenced') blockers.push('old_writers_not_fenced');
  if (!control.journalActive) blockers.push('journal_inactive');
  if (control.newCommits !== 0) blockers.push('new_authority_already_committed');
  const moving = c => canonicalJson([c.state, c.counters, c.journalHigh, c.fenceEpoch, c.stage, c.intents, c.cohorts]);
  if (canonicalJson(before) !== canonicalJson(after) || moving(openedOn) !== moving(control)) blockers.push('moved_during_read');
  if (identityMoved) blockers.push('identity_moved_during_read');
  blockers.push(...Object.keys(result.differences));
  const done = blockers.length === 0;
  return {
    kind: 'prediction_p11_final_parity', done, blockers, bound,
    digest: sha256Hex(canonicalJson({bound, digests: result.digests, inventory: result.inventory, accounting: result.accounting, differences: result.differences})),
    films: result.films, identityScope: {total: result.films.length, covered: result.films.length},
    differences: result.differences, accounting: result.accounting, inventory: result.inventory, digests: result.digests,
  };
}

// Default invocation is inert. `--verify <file>` reads production (SELECT only) and writes the result to a local file.
async function main() {
  const [flag, out] = process.argv.slice(2);
  if (flag !== '--verify' || !out) { process.stdout.write(JSON.stringify({kind: 'inert', wrote: false, usage: 'node scripts/prediction-shadow-final-parity.mjs --verify <result.json>'}) + '\n'); return; }
  const target = readTarget(process.env);
  if (target.databaseId !== PRODUCTION_DATABASE_ID) throw new Error('target_mismatch');
  const db = createHttpD1Env({endpoint: target.endpoint, accountId: target.accountId, apiToken: target.apiToken, databaseId: target.databaseId}).env.DB;
  const startedAt = new Date().toISOString();
  const result = await finalParity(db);
  fs.writeFileSync(out, JSON.stringify({startedAt, finishedAt: new Date().toISOString(), ...result}, null, 1) + '\n');
  process.stdout.write(JSON.stringify({done: result.done, digest: result.digest, blockers: result.blockers}) + '\n');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
