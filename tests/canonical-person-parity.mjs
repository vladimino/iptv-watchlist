import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-759 (ADR 0236 card S8, decision 11 step 5; ADR 0242, ADR 0249): the offline shadow/parity harness for the Canonical Person writers and readers.
// Offline scratch sqlite only: no Cloudflare, TMDB, model or production read/write. The world is built through the REAL S4 writers (mutatePerson/mutateFilm of
// src/canonical-mutations.js, which append the shadow of src/canonical-person-shadow.js in the same batch), reconciled with the REAL S3 plan and dormant membership
// writers, and read with the REAL S7 reader (src/canonical-person-reader.js). The harness under test (src/domain/canonical-person-parity.js) is pure and dormant:
// it compares legacy derived grouping, shadow membership/claims/facts and reader snapshots on one watermark, and must classify expected dedup/coverage separately
// from losses and regressions. Section 1 is pure classification; section 2 is the integrated writer/plan/reader run with a causal delta; section 3 is stale-CAS/replan;
// section 4 is rollback preserving post-merge writes; section 5 pins dormancy and the read-only reader surface.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {mutateFilm, mutatePerson} from '../src/canonical-mutations.js';
import * as Store from '../src/canonical-person-store.js';
import * as Members from '../src/canonical-person-membership.js';
import * as Reader from '../src/canonical-person-reader.js';
import * as R from '../src/domain/canonical-person-reconciliation.js';
import * as P from '../src/domain/canonical-person-parity.js';

globalThis.fetch = () => { throw new Error('network is forbidden for the parity harness and the Person reader'); };
const AT = '2026-12-07T10:00:00.000Z';
const plain = value => JSON.parse(JSON.stringify(value));
const code = promise => promise.then(() => null, error => error.code || error.message);
const kinds = (report, klass) => report.findings.filter(finding => !klass || finding.class === klass).map(finding => finding.kind);

// ---- 1. pure classifications on fabricated snapshots (no database, no second resolver on either side) ----
{
  const LA = 'person:actor/clint-eastwood', TA = 'person:tmdb_actor/190', TD = 'person:tmdb_director/190';
  const rows = [['person:actor/clint-eastwood', 'letterboxd']] ;
  const baseFacts = () => ({
    records: [...rows, [TA, 'tmdb'], [TD, 'tmdb']].map(([record_id, source]) => ({record_id, source})),
    externalIds: [
      {record_id: LA, scheme: 'letterboxd_person', value: 'clint-eastwood', trusted: 1, conflicting: 0, source: 'letterboxd', obtained: 'credit', observed_at: AT, provenance_json: '{}'},
      {record_id: TA, scheme: 'tmdb_person', value: '190', trusted: 1, conflicting: 0, source: 'tmdb', obtained: 'credit', observed_at: AT, provenance_json: '{}'},
      {record_id: TD, scheme: 'tmdb_person', value: '190', trusted: 1, conflicting: 0, source: 'tmdb', obtained: 'credit', observed_at: AT, provenance_json: '{}'},
      {record_id: LA, scheme: 'wikidata', value: 'Q43203', trusted: 1, conflicting: 0, source: 'letterboxd', obtained: 'bridge', observed_at: AT, provenance_json: '{}'},
      {record_id: TA, scheme: 'wikidata', value: 'Q43203', trusted: 1, conflicting: 0, source: 'tmdb', obtained: 'external_ids', observed_at: AT, provenance_json: '{}'},
    ],
    aliases: [LA, TA, TD].map(record_id => ({record_id, kind: 'name', value: 'Clint Eastwood', source: 'credit'})),
    credits: [
      {film_id: 'film:tmdb:1', record_id: LA, role: 'actor', source: 'legacy', source_ordinal: 0},
      {film_id: 'film:tmdb:1', record_id: TA, role: 'actor', source: 'legacy', source_ordinal: 0},
      {film_id: 'film:tmdb:1', record_id: TD, role: 'director', source: 'legacy', source_ordinal: 0},
    ],
  });
  const base = () => ({
    input: {
      persons: [LA, TA, TD].map(id => ({id, original: 'Clint Eastwood', aliases: [{kind: 'name', value: 'Clint Eastwood'}], localization: null})),
      externalIds: baseFacts().externalIds.map(row => ({recordId: row.record_id, scheme: row.scheme, value: row.value, trusted: row.trusted === 1, conflicting: row.conflicting === 1, obtained: row.obtained})),
      credits: [{filmId: 'film:tmdb:1', personId: LA, role: 'actor'}, {filmId: 'film:tmdb:1', personId: TA, role: 'actor'}, {filmId: 'film:tmdb:1', personId: TD, role: 'director'}],
      films: [{id: 'film:tmdb:1', verified: true}],
      decisions: [],
    },
    membership: {[LA]: TA, [TA]: TA, [TD]: TA},
    storedClaims: {'letterboxd_person:clint-eastwood': TA, 'tmdb_person:190': TA, 'wikidata:Q43203': TA},
    legacyCredits: [{filmId: 'film:tmdb:1', personId: LA, role: 'actor'}, {filmId: 'film:tmdb:1', personId: TA, role: 'actor'}, {filmId: 'film:tmdb:1', personId: TD, role: 'director'}],
    legacyInput: {
      persons: [LA, TA, TD].map(id => ({id, original: 'Clint Eastwood', aliases: [], localization: null})),
      credits: [{filmId: 'film:tmdb:1', personId: LA, role: 'actor'}, {filmId: 'film:tmdb:1', personId: TA, role: 'actor'}, {filmId: 'film:tmdb:1', personId: TD, role: 'director'}],
      films: [{id: 'film:tmdb:1', verified: true}],
      decisions: [],
    },
    facts: {before: baseFacts(), after: baseFacts()},
    redirects: [],
    reader: {
      persons: [{personId: TA, requestedId: TA, redirected: false, recordIds: [LA, TA, TD], formerIds: [], aliases: [{value: 'Clint Eastwood'}], filmography: [{filmId: 'film:tmdb:1', roles: ['director', 'actor']}], filmographyComplete: true, partial: {}}],
      keys: [{scheme: 'tmdb_person', value: '190', state: 'resolved', personId: TA, native: true}],
    },
  });
  const snapOf = async w => ({digest: await R.snapshotDigest(w.input), membershipDigest: await R.membershipDigest(w.input, w.membership)});
  const baseWorld = base(); baseWorld.snapshot = await snapOf(baseWorld);
  const report = await P.compareParity(baseWorld);
  assert.equal(report.passed, true, 'the consistent snapshot passes: ' + JSON.stringify(report.findings));
  assert.equal(report.ok, true);
  assert.deepEqual(report.summary, {loss: 0, regression: 0, incomplete: 0, expected_dedup: 0, expected_coverage: 0, ambiguous: 0, unknown: 0}, JSON.stringify(report.findings));

  // a legacy credit with no shadow counterpart is a loss, never expected coverage
  {
    const world = base(); world.legacyCredits = [...world.legacyCredits, {filmId: 'film:tmdb:9', personId: LA, role: 'actor'}];
    world.snapshot = await snapOf(world); const r = await P.compareParity(world);
    assert.equal(r.ok, false); assert.ok(kinds(r, 'loss').includes('credit_missing_in_shadow'), JSON.stringify(r.findings));
  }
  // an alias present in the legacy persons but absent from the shadow fact rows is a loss (and the lossless check fails with it)
  {
    const world = base(); world.facts.after.aliases = world.facts.after.aliases.filter(row => row.record_id !== TA);
    world.snapshot = await snapOf(world); const r = await P.compareParity(world);
    assert.equal(r.ok, false); assert.ok(kinds(r, 'loss').includes('alias_missing_in_shadow'), JSON.stringify(r.findings));
    assert.ok(kinds(r, 'loss').includes('facts_not_lossless'), JSON.stringify(r.findings));
  }
  // a native pair split across two Persons: competing native claim, explained by nothing
  {
    const world = base(); world.membership = {[LA]: TA, [TA]: TA, [TD]: TD}; world.storedClaims = {...world.storedClaims, 'tmdb_person:190': TA};
    world.snapshot = await snapOf(world); const r = await P.compareParity(world);
    assert.equal(r.ok, false);
    assert.ok(r.findings.some(f => f.kind === 'competing_key' && f.class === 'regression'), JSON.stringify(r.findings));
    assert.ok(kinds(r, 'regression').includes('legacy_group_split_in_shadow'), JSON.stringify(r.findings));
  }
  // an owner `different` over bridge-joined records violated by the membership is a regression
  {
    const world = base(); world.input.decisions = [{personIds: [LA, TA], verdict: 'different', at: AT}];
    world.snapshot = await snapOf(world); const r = await P.compareParity(world);
    assert.equal(r.ok, false); assert.ok(kinds(r, 'regression').includes('owner_different_violated'), JSON.stringify(r.findings));
  }
  // the same words over one native key change nothing (ADR 0242): an ambiguous classification, still a pass
  {
    const world = base(); world.input.decisions = [{personIds: [TA, TD], verdict: 'different', at: AT}];
    world.snapshot = await snapOf(world); const r = await P.compareParity(world);
    assert.equal(r.passed, true, JSON.stringify(r.findings));
    assert.ok(r.findings.some(f => f.kind === 'owner_different_native_key' && f.class === 'ambiguous'), JSON.stringify(r.findings));
  }
  // an owner `same` the shadow has not executed is incompleteness, not a loss
  {
    const world = base();
    const OTHER = 'person:role/clint-eastwood';
    world.input.persons.push({id: OTHER, original: 'Clint Eastwood', aliases: [{kind: 'name', value: 'Clint Eastwood'}], localization: null});
    world.legacyInput.persons.push({id: OTHER, original: 'Clint Eastwood', aliases: [], localization: null});
    world.membership[OTHER] = OTHER;
    for (const side of [world.facts.before, world.facts.after]) {
      side.records.push({record_id: OTHER, source: 'legacy'});
      side.aliases.push({record_id: OTHER, kind: 'name', value: 'Clint Eastwood', source: 'credit'});
    }
    world.input.decisions = [{personIds: [TA, OTHER], verdict: 'same', at: AT}];
    world.legacyInput.decisions = world.input.decisions;
    world.snapshot = await snapOf(world); const r = await P.compareParity(world);
    assert.equal(r.ok, true, JSON.stringify(r.findings));
    assert.equal(r.passed, false);
    assert.ok(kinds(r, 'incomplete').includes('legacy_group_split_pending_owner'), JSON.stringify(r.findings));
    assert.equal(r.ownerSamePending.length, 1);
  }
  // a legacy-only record with no credit at all: invisible to every credit/fact check, caught only by population coverage
  {
    const world = base();
    world.legacyInput.persons.push({id: 'person:tmdb_actor/999', original: 'Legacy Only', aliases: [], localization: null});
    world.snapshot = await snapOf(world); const r = await P.compareParity(world);
    assert.equal(r.ok, false);
    assert.ok(r.findings.some(f => f.kind === 'legacy_record_missing_in_shadow' && f.recordId === 'person:tmdb_actor/999'), JSON.stringify(r.findings));
  }
  // a legacy-only alias on a covered record: the legacy name facts are judged from the legacy population, not the shadow's
  {
    const world = base();
    world.legacyInput.persons.find(person => person.id === TA).aliases.push({kind: 'name', value: 'Legacy Only Alias'});
    world.snapshot = await snapOf(world); const r = await P.compareParity(world);
    assert.equal(r.ok, false);
    assert.ok(r.findings.some(f => f.kind === 'alias_missing_in_shadow' && f.value === 'Legacy Only Alias'), JSON.stringify(r.findings));
  }
  // reader coverage is required for acceptance: a missing holder or an untraversed filmography is diagnostic incompleteness, never a pass and never a loss
  {
    const world = base(); world.reader.persons = [];
    world.snapshot = await snapOf(world); const r = await P.compareParity(world);
    assert.equal(r.ok, true, JSON.stringify(r.findings));
    assert.equal(r.passed, false);
    assert.ok(kinds(r, 'incomplete').includes('reader_coverage_missing'), JSON.stringify(r.findings));
    assert.equal(r.reader.complete, false);
  }
  {
    const world = base(); world.reader.persons[0].filmographyComplete = false;
    world.snapshot = await snapOf(world); const r = await P.compareParity(world);
    assert.equal(r.ok, true, JSON.stringify(r.findings));
    assert.equal(r.passed, false);
    assert.ok(kinds(r, 'incomplete').includes('reader_filmography_incomplete'), JSON.stringify(r.findings));
  }
  // omitted required evidence is incomplete, never a silent pass: no filmography array, no completion flag, one digest, one fact side
  {
    const world = base(); delete world.reader.persons[0].filmography;
    world.snapshot = await snapOf(world); const r = await P.compareParity(world);
    assert.equal(r.ok, true, JSON.stringify(r.findings));
    assert.equal(r.passed, false);
    assert.ok(kinds(r, 'incomplete').includes('reader_filmography_not_supplied'), JSON.stringify(r.findings));
  }
  {
    const world = base(); delete world.reader.persons[0].filmographyComplete;
    world.snapshot = await snapOf(world); const r = await P.compareParity(world);
    assert.equal(r.ok, true, JSON.stringify(r.findings));
    assert.equal(r.passed, false);
    assert.ok(kinds(r, 'incomplete').includes('reader_filmography_incomplete'), JSON.stringify(r.findings));
  }
  {
    const world = base(); world.snapshot = await snapOf(world); delete world.snapshot.membershipDigest;
    const r = await P.compareParity(world);
    assert.equal(r.ok, true, JSON.stringify(r.findings));
    assert.equal(r.passed, false);
    assert.ok(kinds(r, 'incomplete').includes('snapshot_digests_incomplete'), JSON.stringify(r.findings));
    assert.equal(r.snapshot.match, null);
  }
  {
    const world = base(); world.facts = {after: world.facts.after};
    world.snapshot = await snapOf(world); const r = await P.compareParity(world);
    assert.equal(r.ok, true, JSON.stringify(r.findings));
    assert.equal(r.passed, false);
    assert.ok(kinds(r, 'incomplete').includes('facts_incomplete'), JSON.stringify(r.findings));
  }
  // a diagnostic partial call (no legacy population, no reader, no snapshot digests) can be ok but never passed
  {
    const world = base(); delete world.legacyInput; delete world.reader;
    const r = await P.compareParity(world);
    assert.equal(r.ok, true, JSON.stringify(r.findings));
    assert.equal(r.passed, false);
    assert.ok(kinds(r, 'incomplete').includes('legacy_population_not_supplied'), JSON.stringify(r.findings));
    assert.ok(kinds(r, 'incomplete').includes('reader_not_supplied'), JSON.stringify(r.findings));
    assert.ok(kinds(r, 'incomplete').includes('snapshot_not_supplied'), JSON.stringify(r.findings));
  }
  // inputs that are not the snapshot their digests claim are a regression, never a pass
  {
    const world = base(); world.snapshot = await snapOf(world); world.snapshot = {...world.snapshot, digest: 'bogus'};
    const r = await P.compareParity(world);
    assert.equal(r.passed, false); assert.ok(kinds(r, 'regression').includes('snapshot_mismatch'), JSON.stringify(r.findings));
    assert.equal(r.snapshot.match, false);
  }
  // a tampered claim map fails claims parity in both directions of the comparison
  {
    const world = base(); delete world.storedClaims['wikidata:Q43203'];
    world.snapshot = await snapOf(world); const r = await P.compareParity(world);
    assert.equal(r.ok, false); assert.equal(r.claims.ok, false);
    assert.deepEqual(r.claims.missing.map(item => item.key), ['wikidata:Q43203']);
  }
  // reader disagreement: a film the shadow facts imply but the reader did not serve, and a retired film id served as a credit
  {
    const world = base(); world.reader.persons[0].filmography = [];
    world.snapshot = await snapOf(world); const r = await P.compareParity(world);
    assert.equal(r.ok, false); assert.ok(kinds(r, 'regression').includes('filmography_missing_film'), JSON.stringify(r.findings));
  }
  {
    const world = base(); world.reader.persons[0].filmographyErrors = [{filmId: 'film:tmdb:9', redirectedTo: 'film:tmdb:1', code: 'person_filmography_noncanonical'}];
    world.snapshot = await snapOf(world); const r = await P.compareParity(world);
    assert.equal(r.ok, false); assert.ok(kinds(r, 'regression').includes('filmography_noncanonical_film'), JSON.stringify(r.findings));
  }
  // key probes: an unknown key is a classification; an ambiguous answer for a claimed key is a reader/writer divergence
  {
    const world = base(); world.reader.keys.push({scheme: 'imdb_nm', value: 'nm0000001', state: 'unknown', personId: null, native: false});
    world.snapshot = await snapOf(world); const r = await P.compareParity(world);
    assert.equal(r.passed, true, JSON.stringify(r.findings));
    assert.ok(r.findings.some(f => f.kind === 'key_unknown' && f.class === 'unknown'), JSON.stringify(r.findings));
  }
  {
    const world = base(); world.reader.keys = [{scheme: 'tmdb_person', value: '190', state: 'ambiguous', personId: null, native: true}];
    world.snapshot = await snapOf(world); const r = await P.compareParity(world);
    assert.equal(r.ok, false); assert.ok(kinds(r, 'regression').includes('key_resolution_mismatch'), JSON.stringify(r.findings));
  }
  // redirects: a chain is a regression even when every target currently holds records
  {
    const world = base(); world.redirects = [{fromId: 'person:tmdb_actor/999', toId: TD}, {fromId: TD, toId: TA}];
    world.snapshot = await snapOf(world); const r = await P.compareParity(world);
    assert.equal(r.ok, false); assert.ok(kinds(r, 'regression').includes('redirect_chain'), JSON.stringify(r.findings));
  }
}

// ---- shared scratch scaffolding (the writers-shadow / reader pattern) ----
const chain = migrated();
let copies = 0;
const copyOf = file => { const target = file.replace(/\.sqlite$/, '-p' + (copies++) + '.sqlite'); fs.copyFileSync(file, target); return target; };
const exec = (file, text) => { const result = sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + text, encoding: 'utf8', maxBuffer: 1 << 28}); if (result.status !== 0) throw new Error(result.stderr); };
const open = file => exec(file, `
  UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1; UPDATE film_person_baseline SET state='verified' WHERE id=1;
  UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1; UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;
  UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1;`);
const world = () => { const file = copyOf(chain); open(file); return file; };
const envOf = (file, hook) => ({DB: d1Standin(file, hook)});
const rev = (file, id) => Number((sql(file, `SELECT COALESCE((SELECT revision FROM canonical_revision WHERE kind='person' AND id='${id}'),0) r`)[0] || {}).r || 0);
const writePerson = (file, id, person = {}) => mutatePerson(envOf(file), {id, expectedRevision: rev(file, id), at: AT, person: {contractVersion: 1, roleId: id.slice(7), externalIds: [], aliases: [], ...person}});
const filmWrite = (file, filmId, credits) => mutateFilm(envOf(file), {id: filmId, expectedRevision: Number((sql(file, `SELECT COALESCE((SELECT revision FROM canonical_revision WHERE kind='film' AND id='${filmId}'),0) r`)[0] || {}).r || 0), at: AT, film: {contractVersion: 1, canonicalIdentity: 'tmdb:' + filmId.split(':').at(-1), originalTitle: 'F', externalIds: [], aliases: []}, credits});
const readInput = file => {
  const persons = sql(file, 'SELECT record_id FROM person_record ORDER BY record_id').map(row => ({id: row.record_id, original: null, aliases: [], localization: null}));
  const byId = new Map(persons.map(person => [person.id, person]));
  for (const row of sql(file, "SELECT record_id,value FROM person_record_alias WHERE kind='name' ORDER BY record_id,value")) byId.get(row.record_id)?.aliases.push({kind: 'name', value: row.value});
  return {
    persons,
    externalIds: sql(file, 'SELECT record_id,scheme,value,trusted,conflicting,obtained FROM person_record_external_id ORDER BY record_id,scheme,value').map(row => ({recordId: row.record_id, scheme: row.scheme, value: row.value, trusted: row.trusted === 1, conflicting: row.conflicting === 1, obtained: row.obtained})),
    credits: sql(file, 'SELECT DISTINCT film_id,record_id,role FROM film_person_credit_record ORDER BY film_id,record_id,role').map(row => ({filmId: row.film_id, personId: row.record_id, role: row.role})),
    films: sql(file, 'SELECT id,canonical_identity FROM film ORDER BY id').map(row => ({id: row.id, verified: /^tmdb(_tv)?:[0-9]+$/.test(row.canonical_identity ?? '')})),
    decisions: [],
  };
};
const readMembership = file => Object.fromEntries(sql(file, 'SELECT record_id,person_id FROM person_record ORDER BY record_id').map(row => [row.record_id, row.person_id]));
const readRevisions = file => Object.fromEntries([...new Set(Object.values(readMembership(file)))].map(id => [id, rev(file, id)]));
const readFacts = file => ({
  records: sql(file, 'SELECT record_id,source FROM person_record ORDER BY record_id'),
  externalIds: sql(file, 'SELECT record_id,scheme,value,trusted,conflicting,source,obtained,observed_at,provenance_json FROM person_record_external_id ORDER BY record_id,scheme,value'),
  aliases: sql(file, 'SELECT record_id,kind,value,source FROM person_record_alias ORDER BY record_id,kind,value,source'),
  credits: sql(file, 'SELECT film_id,record_id,role,source,source_ordinal FROM film_person_credit_record ORDER BY film_id,record_id,role,source,source_ordinal'),
});
const readLegacyCredits = file => sql(file, 'SELECT film_id,person_id,role FROM film_person_credit ORDER BY film_id,person_id,role').map(row => ({filmId: row.film_id, personId: row.record_id ?? row.person_id, role: row.role}));
const readLegacyInput = file => {
  // The existing legacy projection mapping (`d1IdentityPersons` of src/catalog-d1.js) over the legacy tables, collected independently of the shadow:
  // `person` ids, `person_alias` name facts (first as `original`, the rest as aliases), reviewed/provisional localization.
  const byId = new Map(sql(file, 'SELECT id FROM person ORDER BY id').map(row => [row.id, {id: row.id, original: null, aliases: [], localization: null, localizationConflicts: [], roleLinks: []}]));
  for (const row of sql(file, "SELECT person_id,kind,value FROM person_alias WHERE kind='name' ORDER BY person_id,kind,value")) {
    const person = byId.get(row.person_id); if (!person) continue;
    if (person.original === null) person.original = row.value; else person.aliases.push({kind: 'name', value: row.value});
  }
  for (const row of sql(file, "SELECT person_id,status,source,value FROM person_dimension WHERE dimension='localization' ORDER BY person_id")) {
    const person = byId.get(row.person_id);
    if (person && (row.status === 'reviewed' || row.status === 'provisional') && row.value) person.localization = {status: row.status, value: row.value, source: row.source ?? null};
  }
  return {persons: [...byId.values()], credits: readLegacyCredits(file), films: readInput(file).films, decisions: []};
};
const readRedirects = file => sql(file, 'SELECT from_id,to_person_id FROM person_redirect ORDER BY from_id').map(row => ({fromId: row.from_id, toId: row.to_person_id}));
const storedClaims = file => R.claimMapOf(sql(file, R.RECONCILIATION_CLAIMS_SQL));
const applyUnit = (file, unit) => unit.kind === 'merge'
  ? Members.mergePersons(envOf(file), R.mergeInput(unit, {revisions: Object.fromEntries(unit.personIds.map(id => [id, rev(file, id)])), at: AT}))
  : Members.splitPerson(envOf(file), R.splitInput(unit, {revision: rev(file, unit.personId), at: AT}));
const applyPlan = async (file, plan) => {
  let current = plan, applied = 0;
  for (let round = 0; round < 25 && !current.complete; round++) {
    const batch = R.nextBatch(current);
    if (!batch.length) break;
    for (const unit of batch) { await applyUnit(file, unit); applied++; }
    current = await R.planReconciliation(readInput(file), {membership: readMembership(file), revisions: readRevisions(file)});
  }
  return {plan: current, applied};
};
const readerSnapshot = async (file, trace) => {
  const env = envOf(file, {onQuery: text => trace.push(text)});
  const persons = [];
  for (const personId of [...new Set(Object.values(readMembership(file)))].sort()) {
    const read = await Reader.readCanonicalPerson(env, personId);
    assert.equal(read.found, true, 'reader finds holder ' + personId);
    const films = [];
    let cursor = null, complete = false;
    for (let page = 0; page < 50 && !complete; page++) {
      const result = await Reader.readPersonFilmography(env, {personId, limit: 2, ...(cursor ? {cursor} : {})});
      films.push(...result.films);
      complete = result.complete;
      cursor = result.nextCursor;
    }
    assert.equal(complete, true, 'filmography traversal completes for ' + personId);
    persons.push({personId: read.id, requestedId: read.requestedId, redirected: read.redirected, recordIds: read.records.map(item => item.recordId), formerIds: read.formerIds, partial: read.partial, aliases: read.aliases, filmography: films, filmographyComplete: true});
  }
  return persons;
};

// ---- 2. integrated run: real S4 writers, S3 baseline plan, causal delta, S7 reader, one watermark ----
{
  const TA = 'person:tmdb_actor/190', TD = 'person:tmdb_director/190', LA = 'person:actor/clint-eastwood', LD = 'person:director/clint-eastwood';
  const TB = 'person:tmdb_actor/555', LB = 'person:actor/bridge-only';
  const NS = 'person:tmdb_actor/601';
  const AA = 'person:actor/amb-a', AB = 'person:actor/amb-b';
  const file = world();
  await writePerson(file, TA, {externalIds: [{scheme: 'tmdb_person', value: '190', trusted: true}, {scheme: 'wikidata', value: 'Q43203', trusted: true}], aliases: [{kind: 'name', value: 'Clint Eastwood'}]});
  await writePerson(file, LA, {externalIds: [{scheme: 'letterboxd_person', value: 'clint-eastwood', trusted: true}, {scheme: 'wikidata', value: 'Q43203', trusted: true}], aliases: [{kind: 'name', value: 'Clint Eastwood'}]});
  await writePerson(file, TD, {externalIds: [{scheme: 'tmdb_person', value: '190', trusted: true}], aliases: [{kind: 'name', value: 'Clint Eastwood'}]});
  await writePerson(file, LD, {externalIds: [{scheme: 'letterboxd_person', value: 'clint-eastwood', trusted: true}], aliases: [{kind: 'name', value: 'Clint Eastwood'}]});
  await writePerson(file, TB, {externalIds: [{scheme: 'tmdb_person', value: '555', trusted: true}, {scheme: 'wikidata', value: 'Q555', trusted: true}], aliases: [{kind: 'name', value: 'Bridge Only'}]});
  await writePerson(file, LB, {externalIds: [{scheme: 'letterboxd_person', value: 'bridge-only', trusted: true}, {scheme: 'wikidata', value: 'Q555', trusted: true}], aliases: [{kind: 'name', value: 'Bridge Only'}]});
  await writePerson(file, NS, {externalIds: [{scheme: 'tmdb_person', value: '601', trusted: true}], aliases: [{kind: 'name', value: 'Clint Eastwood'}]});
  await writePerson(file, AA, {externalIds: [{scheme: 'letterboxd_person', value: 'amb-a', trusted: true}, {scheme: 'imdb_nm', value: 'nm7779999', trusted: true}], aliases: [{kind: 'name', value: 'Ambiguous Name'}]});
  await writePerson(file, AB, {externalIds: [{scheme: 'letterboxd_person', value: 'amb-b', trusted: true}, {scheme: 'imdb_nm', value: 'nm7779999', trusted: true}], aliases: [{kind: 'name', value: 'Ambiguous Name'}]});
  await filmWrite(file, 'film:tmdb:1', {upsert: [{personId: TA, role: 'actor'}, {personId: LA, role: 'actor'}, {personId: TD, role: 'director'}, {personId: TD, role: 'actor'}]});
  await filmWrite(file, 'film:tmdb:2', {upsert: [{personId: TA, role: 'actor'}, {personId: TB, role: 'director'}]});
  await filmWrite(file, 'film:tmdb:3', {upsert: [{personId: LB, role: 'actor'}]});

  const membership0 = readMembership(file);
  assert.equal(membership0[LD], TA, 'S4: the letterboxd director record joins the native holder in the same batch');
  assert.equal(membership0[LB], TB, 'S4: the corroborated bridge admits the letterboxd record to the TMDB holder');
  assert.equal(membership0[AB], AB, 'S4: two plausible holders of one bridge key admit nobody');
  const facts0 = readFacts(file);
  const revisions0 = readRevisions(file);
  const plan0 = await R.planReconciliation(readInput(file), {membership: membership0, revisions: revisions0});
  const settled = await applyPlan(file, plan0);
  assert.equal(settled.plan.complete, true, 'the S3 plan is complete over the S4-kept shadow: ' + JSON.stringify(settled.plan.totals));
  assert.ok(settled.plan.candidates.some(item => item.reason === 'conflicting_keys' && (item.keys || []).includes('imdb_nm:nm7779999')), 'the ambiguous bridge is a computed candidate');
  assert.ok(settled.plan.candidates.some(item => item.reason === 'same_name'), 'the namesake is a computed candidate');

  // a legacy write between the baseline and the final read: the causal delta must seed exactly its neighbourhood
  // a keyless role record arrives after the baseline and joins through the bridge it carries: no second native id, so the union is compatible
  const LATE = 'person:role/late-join';
  await writePerson(file, LATE, {externalIds: [{scheme: 'wikidata', value: 'Q43203', trusted: true}], aliases: [{kind: 'name', value: 'Clint Eastwood'}]});
  await filmWrite(file, 'film:tmdb:2', {upsert: [{personId: LATE, role: 'actor'}]});
  assert.equal(readMembership(file)[LATE], TA, 'S4: the late keyless record joins the bridge holder in its own batch');
  const delta = await R.planDelta(plan0, readInput(file), {membership: readMembership(file), revisions: readRevisions(file)});
  assert.ok(delta.closure.recordIds.includes(LATE), 'the delta closure reaches the late record');
  assert.ok(delta.closure.recordIds.includes(TA), 'the delta closure reaches the holder it joined');
  assert.ok(!delta.closure.recordIds.includes(NS), 'the unrelated namesake stays outside the closure');
  await applyPlan(file, await R.planReconciliation(readInput(file), {membership: readMembership(file), revisions: readRevisions(file)}));
  // a write to a low-revision Person after the baseline: a catalog MAX(revision) would stay unchanged, the S3 manifest must name it
  await writePerson(file, NS, {aliases: [{kind: 'name', value: 'Clint Eastwood'}, {kind: 'name', value: 'Later Name'}]});
  assert.ok(rev(file, NS) > revisions0[NS], 'the namesake holder revision moved after the baseline');

  const trace = [];
  const factsBeforeReader = readFacts(file);
  const persons = await readerSnapshot(file, trace);
  assert.ok(trace.length > 0 && trace.every(text => /^\s*(SELECT|WITH)\b/i.test(text)), 'every reader statement is a read: ' + trace.find(text => !/^\s*(SELECT|WITH)\b/i.test(text)));
  assert.equal(JSON.stringify(readFacts(file)), JSON.stringify(factsBeforeReader), 'the reader changed no fact row');
  const probes = [];
  for (const key of [{scheme: 'tmdb_person', value: '190'}, {scheme: 'wikidata', value: 'Q43203'}, {scheme: 'letterboxd_person', value: 'clint-eastwood'}, {scheme: 'imdb_nm', value: 'nm7779999'}, {scheme: 'imdb_nm', value: 'nm0000000'}]) {
    probes.push(await Reader.resolvePersonByKey(envOf(file), key));
  }
  const finalInput = readInput(file), finalMembership = readMembership(file);
  const report = await P.compareParity({
    input: finalInput,
    membership: finalMembership,
    storedClaims: storedClaims(file),
    legacyInput: readLegacyInput(file),
    facts: {before: facts0, after: readFacts(file)},
    redirects: readRedirects(file),
    reader: {persons, keys: probes},
    snapshot: {digest: await R.snapshotDigest(finalInput), membershipDigest: await R.membershipDigest(finalInput, finalMembership)},
    baseline: plan0,
    revisions: readRevisions(file),
  });
  assert.equal(report.ok, true, JSON.stringify(report.findings, null, 1));
  assert.equal(report.passed, true, JSON.stringify(report.findings, null, 1));
  assert.equal(report.snapshot.match, true);
  assert.equal(report.reader.complete, true);
  assert.equal(report.legacy.supplied, true);
  assert.ok(report.manifest.movedPersons.includes(NS), 'the manifest names the low-revision write a catalog MAX would hide: ' + JSON.stringify(report.manifest));
  assert.ok(report.manifest.movedPersons.includes(TA), 'the manifest names the holder the late record joined');
  assert.equal(report.summary.loss, 0);
  assert.equal(report.summary.regression, 0);
  assert.ok(report.findings.some(f => f.kind === 'legacy_groups_merged' && f.class === 'expected_dedup' && f.recordIds.includes(LB)), 'the bridge-only dedup is expected, not a loss: ' + JSON.stringify(report.findings));
  assert.ok(report.findings.some(f => f.kind === 'competing_key' && f.key === 'imdb_nm:nm7779999' && f.class === 'ambiguous'), JSON.stringify(report.findings));
  assert.ok(report.findings.some(f => f.kind === 'key_ambiguous' && f.key === 'imdb_nm:nm7779999'), JSON.stringify(report.findings));
  assert.ok(report.findings.some(f => f.kind === 'key_unknown' && f.key === 'imdb_nm:nm0000000' && f.class === 'unknown'), JSON.stringify(report.findings));
  assert.ok(report.candidates.some(item => item.reason === 'conflicting_keys'), JSON.stringify(report.candidates));
  assert.ok(report.candidates.some(item => item.reason === 'same_name'), JSON.stringify(report.candidates));
  const clint = persons.find(item => item.personId === TA);
  assert.deepEqual(clint.recordIds, [LA, LATE, LD, TA, TD].sort(), 'the reader serves the whole merged membership');
  assert.ok(clint.filmography.some(item => item.filmId === 'film:tmdb:1' && item.roles.includes('director') && item.roles.includes('actor')), 'dual-role film served once with both roles');
  // a legacy-only catalog Person with no credit and no shadow row, plus a legacy-only alias on a covered record:
  // only the independently collected legacy population sees either (the shadow collector SELECTs cannot)
  exec(file, `INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('person:tmdb_actor/999','tmdb_actor/999',1,'${AT}');INSERT INTO person_alias (person_id,kind,value,provenance_json) VALUES ('person:tmdb_actor/999','name','Legacy Only',NULL),('${TA}','name','Legacy Only Alias',NULL);`);
  const legacyOnly = await P.compareParity({
    input: finalInput, membership: finalMembership, storedClaims: storedClaims(file), legacyInput: readLegacyInput(file),
    facts: {before: facts0, after: readFacts(file)}, redirects: readRedirects(file), reader: {persons, keys: probes},
    snapshot: {digest: await R.snapshotDigest(finalInput), membershipDigest: await R.membershipDigest(finalInput, finalMembership)},
  });
  assert.equal(legacyOnly.ok, false, JSON.stringify(legacyOnly.findings, null, 1));
  assert.ok(legacyOnly.findings.some(f => f.kind === 'legacy_record_missing_in_shadow' && f.recordId === 'person:tmdb_actor/999'), JSON.stringify(legacyOnly.findings));
  assert.ok(legacyOnly.findings.some(f => f.kind === 'alias_missing_in_shadow' && f.value === 'Legacy Only Alias'), JSON.stringify(legacyOnly.findings));
}

// ---- 3. stale plan, CAS failure and re-plan on the real writers ----
{
  const A = 'person:actor/cas-a', B = 'person:tmdb_actor/910';
  const file = world();
  exec(file, `INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('${A}','${A.slice(7)}',1,'${AT}'),('${B}','${B.slice(7)}',1,'${AT}');INSERT INTO film (id,contract_version,canonical_identity,updated_at) VALUES ('film:tmdb:1',1,'tmdb:1','${AT}');`);
  const seed = (id, rows, credits) => Store.writeRecordEvidence(envOf(file), {at: AT, personId: id, expectedRevision: rev(file, id), records: [{recordId: id, source: id.startsWith('person:tmdb') ? 'tmdb' : 'letterboxd', externalIds: rows, aliases: [{value: 'Cas Name', source: 'tmdb', type: 'credit', observedAt: AT}], credits}]});
  await seed(A, [{scheme: 'letterboxd_person', value: 'cas-a', trusted: true, source: 'letterboxd', obtained: 'credit', observedAt: AT}, {scheme: 'wikidata', value: 'Q910', trusted: true, source: 'letterboxd', obtained: 'bridge', observedAt: AT}], [{filmId: 'film:tmdb:1', role: 'actor', source: 'letterboxd', sourceOrdinal: 0, observedAt: AT}]);
  await seed(B, [{scheme: 'tmdb_person', value: '910', trusted: true, source: 'tmdb', obtained: 'credit', observedAt: AT}, {scheme: 'wikidata', value: 'Q910', trusted: true, source: 'tmdb', obtained: 'external_ids', observedAt: AT}], [{filmId: 'film:tmdb:1', role: 'actor', source: 'tmdb', sourceOrdinal: 0, observedAt: AT}]);
  const facts0 = readFacts(file);
  const plan0 = await R.planReconciliation(readInput(file), {membership: readMembership(file), revisions: readRevisions(file)});
  const unit = plan0.units.find(item => item.kind === 'merge');
  assert.ok(unit && unit.status === 'ready', JSON.stringify(plan0.units));
  const staleRevisions = Object.fromEntries(unit.personIds.map(id => [id, rev(file, id)]));
  // a writer commits between the plan and its execution: the planned revisions are stale
  await seed(B, [{scheme: 'imdb_nm', value: 'nm9100000', trusted: true, source: 'tmdb', obtained: 'external_ids', observedAt: AT}], []);
  const failure = await code(Members.mergePersons(envOf(file), R.mergeInput(unit, {revisions: staleRevisions, at: AT})));
  assert.ok(['film_person_revision_conflict', 'film_person_precondition'].includes(failure), 'the stale unit is refused, not forced: ' + failure);
  assert.equal(readMembership(file)[A], A, 'nothing merged on the refused command');
  // the harness itself refuses the stale plan as evidence
  const staleReport = await P.compareParity({input: readInput(file), membership: readMembership(file), storedClaims: storedClaims(file), facts: {before: facts0, after: readFacts(file)}, redirects: readRedirects(file), plan: plan0});
  assert.equal(staleReport.passed, false);
  assert.ok(staleReport.validation.failed.includes('plan_is_current'), JSON.stringify(staleReport.validation));
  // re-plan from live state and execute: the fresh unit commits and the final parity passes
  const replanned = await R.planReconciliation(readInput(file), {membership: readMembership(file), revisions: readRevisions(file)});
  const fresh = replanned.units.find(item => item.kind === 'merge');
  assert.ok(fresh && fresh.status === 'ready', JSON.stringify(replanned.units));
  assert.equal((await applyUnit(file, fresh)).already, false);
  // final parity as a diagnostic partial call: evidence, legacy population and snapshot are supplied, reader coverage is not, so it can be ok but never passed
  const finalInput = readInput(file), finalMembership = readMembership(file);
  const report = await P.compareParity({input: finalInput, membership: finalMembership, storedClaims: storedClaims(file), legacyInput: readLegacyInput(file), facts: {before: facts0, after: readFacts(file)}, redirects: readRedirects(file), snapshot: {digest: await R.snapshotDigest(finalInput), membershipDigest: await R.membershipDigest(finalInput, finalMembership)}});
  assert.equal(report.ok, true, JSON.stringify(report.findings, null, 1));
  assert.equal(report.passed, false, 'a diagnostic report without reader coverage never passes');
  assert.ok(kinds(report, 'incomplete').includes('reader_not_supplied'), JSON.stringify(report.findings));
}

// ---- 4. rollback of a merge preserves the writes made since the merge (ADR 0236 decision 11 step 7) ----
{
  const A = 'person:actor/roll-back', B = 'person:tmdb_actor/920';
  const file = world();
  exec(file, `INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('${A}','${A.slice(7)}',1,'${AT}'),('${B}','${B.slice(7)}',1,'${AT}');INSERT INTO film (id,contract_version,canonical_identity,updated_at) VALUES ('film:tmdb:1',1,'tmdb:1','${AT}');`);
  const seed = (id, rows, credits) => Store.writeRecordEvidence(envOf(file), {at: AT, personId: id, expectedRevision: rev(file, id), records: [{recordId: id, source: id.startsWith('person:tmdb') ? 'tmdb' : 'letterboxd', externalIds: rows, aliases: [{value: 'Roll Back', source: 'tmdb', type: 'credit', observedAt: AT}], credits}]});
  await seed(A, [{scheme: 'letterboxd_person', value: 'roll-back', trusted: true, source: 'letterboxd', obtained: 'credit', observedAt: AT}, {scheme: 'wikidata', value: 'Q920', trusted: true, source: 'letterboxd', obtained: 'bridge', observedAt: AT}], [{filmId: 'film:tmdb:1', role: 'actor', source: 'letterboxd', sourceOrdinal: 0, observedAt: AT}]);
  await seed(B, [{scheme: 'tmdb_person', value: '920', trusted: true, source: 'tmdb', obtained: 'credit', observedAt: AT}, {scheme: 'wikidata', value: 'Q920', trusted: true, source: 'tmdb', obtained: 'external_ids', observedAt: AT}], []);
  const facts0 = readFacts(file);
  const plan0 = await R.planReconciliation(readInput(file), {membership: readMembership(file), revisions: readRevisions(file)});
  const unit = plan0.units.find(item => item.kind === 'merge');
  assert.ok(unit && unit.status === 'ready');
  await applyUnit(file, unit);
  const survivor = readMembership(file)[A];
  assert.equal(readMembership(file)[B], survivor, 'the merge committed through the real writer');
  // a write made AFTER the merge, through the standing S4 writer: it must survive the rollback in both shapes
  await filmWrite(file, 'film:tmdb:2', {upsert: [{personId: B, role: 'director'}]});
  // the bridge is rejected, so the evidence model separates them again; the split reverts the merge ledger row
  await Members.rejectKeyRow(envOf(file), {scheme: 'wikidata', value: 'Q920', recordId: A, source: 'owner', observedAt: AT, expectedRevisions: {[survivor]: rev(file, survivor)}, at: AT});
  const correction = await R.planReconciliation(readInput(file), {membership: readMembership(file), revisions: readRevisions(file)});
  const split = correction.units.find(item => item.kind === 'split' && item.status === 'ready');
  assert.ok(split, JSON.stringify(correction.units));
  await Members.splitPerson(envOf(file), {...R.splitInput(split, {revision: rev(file, split.personId), at: AT}), reverts: unit.mergeId});
  const membership = readMembership(file);
  assert.notEqual(membership[A], membership[B], 'the rollback separated the records again');
  const ledger = sql(file, `SELECT reverted_by FROM person_merge WHERE merge_id='${unit.mergeId}'`)[0];
  assert.ok(ledger?.reverted_by, 'the ledger records the revert');
  const shadowCredit = sql(file, `SELECT COUNT(*) n FROM film_person_credit_record WHERE film_id='film:tmdb:2' AND record_id='${B}' AND role='director'`)[0].n;
  const legacyCredit = sql(file, `SELECT COUNT(*) n FROM film_person_credit WHERE film_id='film:tmdb:2' AND person_id='${B}' AND role='director'`)[0].n;
  assert.equal(Number(shadowCredit), 1, 'the post-merge credit is still in the shadow after rollback');
  assert.equal(Number(legacyCredit), 1, 'and still in the legacy authority');
  const loss = R.compareFacts(facts0, readFacts(file));
  assert.equal(loss.ok, true, 'nothing was lost across merge, late write, rejection and rollback: ' + JSON.stringify(loss));
  assert.ok(loss.rejected.some(item => item.key.includes('wikidata')), 'the one permitted change is the rejected bridge row');
  // this Store-seeded world has no legacy credit rows for the seeded credits (the Store never writes them), so the legacy
  // side is the film_person_credit table as it is: the seeded shadow credits are expected coverage, the late S4 credit is mirrored.
  const report = await P.compareParity({input: readInput(file), membership, storedClaims: storedClaims(file), legacyInput: readLegacyInput(file), facts: {before: facts0, after: readFacts(file)}, redirects: readRedirects(file), snapshot: {digest: await R.snapshotDigest(readInput(file)), membershipDigest: await R.membershipDigest(readInput(file), membership)}});
  assert.equal(report.ok, true, JSON.stringify(report.findings, null, 1));
  assert.equal(report.passed, false, 'a diagnostic report without reader coverage never passes');
  assert.ok(report.findings.some(f => f.kind === 'shadow_only_credits' && f.class === 'expected_coverage'), JSON.stringify(report.findings));
  assert.ok(report.findings.some(f => f.kind === 'rejected_bridge_rows'), JSON.stringify(report.findings));
}

// ---- 5. dormancy: nothing in the Worker imports the harness, and it is not bundled ----
{
  const read = name => fs.readFileSync('src/' + name, 'utf8');
  const importers = [];
  const walk = dir => fs.readdirSync(dir, {withFileTypes: true}).forEach(entry => {
    const path = dir + '/' + entry.name;
    if (entry.isDirectory()) walk(path);
    else if (entry.name.endsWith('.js') && !path.endsWith('canonical-person-parity.js') && /from\s+['"][^'"]*canonical-person-parity(\.js)?['"]/.test(read(path.slice(4)))) importers.push(path.slice(4));
  });
  walk('src');
  assert.deepEqual(importers, [], 'no Worker module imports the parity harness');
  assert.ok(!fs.readFileSync('build.mjs', 'utf8').includes('canonical-person-parity'), 'the build does not bundle the parity harness');
  assert.deepEqual(plain(P.FINDING_CLASSES), ['loss', 'regression', 'incomplete', 'expected_dedup', 'expected_coverage', 'ambiguous', 'unknown']);
  for (const [name, query] of Object.entries(P.PARITY_SNAPSHOT_SQL)) {
    if (typeof query === 'string') assert.match(query, /^\s*SELECT\b/i, name + ' is a read');
  }
  assert.equal(P.PARITY_SNAPSHOT_SQL.shadowClaims, R.RECONCILIATION_CLAIMS_SQL, 'the harness claims query is the S3 one, not a copy');
}
console.log('canonical-person-parity: ok');
