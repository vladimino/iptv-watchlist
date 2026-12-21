// AIR-759 / ADR 0236 (Accepted) card S8, decision 11 step 5, as amended by ADR 0242 and ADR 0249: the PURE, OFFLINE shadow/parity harness for the Canonical Person writers (S4) and reader (S7).
// No I/O, no D1, no clock, no provider call. Nothing in the Worker imports this module; it is not bundled and no route, Task or cron calls it (tests/canonical-person-parity.mjs pins this).
// It is NOT a second resolver and NOT a second validator: every identity decision is the one `canonicalPersons` (src/domain/canonical-person.js), every reconciliation verdict is
// `validateReconciliation` (src/domain/canonical-person-reconciliation.js, card S3), and every reader answer it judges is a snapshot produced by the S7 reader (card S7). This module only compares, on ONE consistent snapshot (same watermark, same evidence), three views of the same facts:
//   legacy  - the derived-only grouping `canonicalPersons` without stored evidence (the pre-0058 runtime grouping behind the person identity projection);
//   shadow  - the stored membership (`person_record.person_id`), the persisted claim map (`person_key_claim`) and the record-keyed facts;
//   reader  - S7 snapshots (`readCanonicalPerson` / `readPersonFilmography` / `resolvePersonByKey`) collected by the caller at the same snapshot.
// The production operation V1 (ADR 0236 decision 11 step 5) later runs this harness read-only against the live reconciled schema under its own owner-approved scope; code delivery
// here (S8) and the operation's acceptance (V1) are separate outcomes, and nothing here is a GO for V1 or O3 (see docs/runbooks/canonical-person-reconciliation.md).
//
// Expected differences are classified, never silently accepted and never counted as losses: the shadow legitimately JOINS legacy groups the derived grouping kept apart
// (native identity and corroborated bridge evidence, ADR 0242) and legitimately SEPARATES a legacy group the evidence model no longer joins (a rejected bridge, an owner
// `different`, two distinct native ids); the reader legitimately serves the complete filmography of a merged Person, which is wider than any single legacy record's credits.
// A difference the evidence model does not explain, a fact that vanished, a claim that moved, a redirect that broke, an owner constraint the membership violates, a reader answer
// that disagrees with the shadow facts it was read from, a legacy record or alias absent from the shadow, or inputs that are not the one snapshot their digests claim: those are losses or regressions and fail the report.
//
// Verdict: `ok` means no loss and no regression (incompleteness alone does not fail it). `passed` is the V1 acceptance criterion and additionally requires the S3 validation ok and complete at this snapshot,
// the independent legacy population supplied, the snapshot digests matching the supplied inputs, the before/after facts supplied, and complete reader coverage of the cohort (every holder present, no cut
// page treated as complete). Anything less is a diagnostic partial report: `ok` may be true but `passed` is false. Unknown/ambiguous identity classifications (computed candidates, competing keys, a key
// nobody holds) stay nonblocking; a cut reader page is incompleteness, never a loss and never a pass.
import {canonicalPersons, nativeKey, personFold} from './canonical-person.js';
import {compareClaims, compareFacts, deriveClaims, membershipDigest, snapshotDigest, validateReconciliation, RECONCILIATION_CLAIMS_SQL} from './canonical-person-reconciliation.js';

export const PARITY_VERSION = 1;
// Finding classes. `loss` and `regression` fail `ok`; `incomplete` fails only `passed`; the rest are expected differences or computed classifications.
export const FINDING_CLASSES = Object.freeze(['loss', 'regression', 'incomplete', 'expected_dedup', 'expected_coverage', 'ambiguous', 'unknown']);
const FAILING = new Set(['loss', 'regression']);

const text = (left, right) => (left < right ? -1 : left > right ? 1 : 0);
const sorted = values => [...new Set(values)].sort(text);
const records = value => (Array.isArray(value) ? value : []);
const personOf = (membership, recordId) => {
  if (!membership) return recordId;
  const value = membership instanceof Map ? membership.get(recordId) : membership[recordId];
  return typeof value === 'string' && value ? value : recordId;
};
const hasMember = (membership, recordId) => Boolean(membership) && (membership instanceof Map ? membership.has(recordId) : typeof membership[recordId] === 'string');
const tokenOf = (scheme, value) => scheme + ':' + value;
const creditOf = credit => credit.filmId + '\n' + credit.personId + '\n' + credit.role;
const rolesOfFilm = (credits, filmId) => sorted(credits.filter(credit => credit.filmId === filmId).map(credit => credit.role)).sort((a, b) => (a === 'director' ? -1 : b === 'director' ? 1 : text(a, b)));

// The complete reverse filmography the shadow facts imply for one Person: distinct Films of its member records, every role in each Film (ADR 0236 decision 9, the S7 contract).
export function expectedFilmography(credits, membership, personId) {
  const byFilm = new Map();
  for (const credit of records(credits)) {
    if (personOf(membership, credit.personId) !== personId) continue;
    if (!byFilm.has(credit.filmId)) byFilm.set(credit.filmId, new Set());
    byFilm.get(credit.filmId).add(credit.role);
  }
  return [...byFilm.entries()].sort(([a], [b]) => text(a, b)).map(([filmId, roles]) => ({filmId, roles: ['director', 'actor'].filter(role => roles.has(role))}));
}

// The same answer for EVERY Person from one pass over the credits (the per-Person call above scans all credits, so calling it per holder is quadratic in the catalog).
// Verdict semantics are those of expectedFilmography exactly: distinct Films of the member records, director before actor, Films in id order.
export function filmographyIndex(credits, membership) {
  const byPerson = new Map();
  for (const credit of records(credits)) {
    const personId = personOf(membership, credit.personId);
    if (!byPerson.has(personId)) byPerson.set(personId, new Map());
    const films = byPerson.get(personId);
    if (!films.has(credit.filmId)) films.set(credit.filmId, new Set());
    films.get(credit.filmId).add(credit.role);
  }
  const out = new Map();
  for (const [personId, films] of byPerson) out.set(personId, [...films.entries()].sort(([a], [b]) => text(a, b)).map(([filmId, roles]) => ({filmId, roles: ['director', 'actor'].filter(role => roles.has(role))})));
  return out;
}

// The exact read-only snapshot queries a V1 runner collects at one snapshot. The pure module above consumes the mapped shapes; the mapping is the runner's one job:
// credits rows become {filmId, personId: record_id, role}; films become {id, verified} with `filmVerified` of src/domain/canonical-person.js; claims become the
// {'scheme:value': person_id} map of `claimMapOf`. The two populations are collected INDEPENDENTLY: `input.persons` from the shadow tables (evidence side), and
// `legacyInput.persons` from the legacy inventory with the existing legacy projection mapping (`d1IdentityPersons` of src/catalog-d1.js: `person` ids, `person_alias`
// name facts with the first as `original`, reviewed/provisional `person_dimension` localization, localization conflicts) — legacy aliases are never read from the shadow.
// Every query is a SELECT; none writes, and a cohort-scoped runner adds its own `person_id IN (...)` bound to the same texts.
export const PARITY_SNAPSHOT_SQL = Object.freeze({
  shadowPersons: 'SELECT record_id AS id FROM person_record ORDER BY record_id',
  shadowExternalIds: 'SELECT record_id, scheme, value, trusted, conflicting, obtained FROM person_record_external_id ORDER BY record_id, scheme, value',
  shadowCredits: 'SELECT DISTINCT film_id, record_id, role FROM film_person_credit_record ORDER BY film_id, record_id, role',
  shadowClaims: RECONCILIATION_CLAIMS_SQL,
  shadowRedirects: 'SELECT from_id, to_person_id FROM person_redirect ORDER BY from_id',
  films: 'SELECT id, canonical_identity FROM film ORDER BY id',
  legacyCredits: 'SELECT film_id, person_id, role FROM film_person_credit ORDER BY film_id, person_id, role',
  legacyPersons: 'SELECT id FROM person ORDER BY id',
  legacyLocalization: "SELECT person_id, status, source, value, provenance_json FROM person_dimension WHERE dimension = 'localization' ORDER BY person_id",
  legacyAliases: "SELECT person_id AS record_id, kind, value FROM person_alias WHERE kind = 'name' ORDER BY record_id, value",
  facts: Object.freeze({
    records: 'SELECT record_id, source FROM person_record ORDER BY record_id',
    externalIds: 'SELECT record_id, scheme, value, trusted, conflicting, source, obtained, observed_at, provenance_json FROM person_record_external_id ORDER BY record_id, scheme, value',
    aliases: 'SELECT record_id, kind, value, source FROM person_record_alias ORDER BY record_id, kind, value, source',
    credits: 'SELECT film_id, record_id, role, source, source_ordinal FROM film_person_credit_record ORDER BY film_id, record_id, role, source, source_ordinal',
  }),
});
export {RECONCILIATION_CLAIMS_SQL};

// Compare legacy, shadow and (optionally) reader snapshots of the same evidence at the same snapshot. `input` is the evidence-mode snapshot `planReconciliation` takes
// (externalIds required); `membership` is the shadow `recordId -> personId` read with it; `storedClaims` is the persisted claim map read with it. `legacyInput` is the
// INDEPENDENT legacy projection snapshot {persons, credits, films, decisions} (the `d1IdentityPersons` mapping over the legacy tables; omitted = diagnostic mode, the
// legacy side falls back to `input` and `passed` cannot be true). `legacyCredits` defaults to `legacyInput.credits`, then the shadow distinct credits (the runner passes
// the legacy table's rows so a credit the mirror dropped is a loss, not an assumption). `facts` is the {before, after} record-keyed pair `validateReconciliation`/
// `compareFacts` judge. `redirects` is the person_redirect rows (null = not supplied, redirect checks skipped).
// `reader` is {persons: [{requestedId, personId, redirected, recordIds, formerIds, partial, filmography, filmographyComplete}], keys: [{state, personId, native, key: {scheme, value}}]}:
// the S7 `readCanonicalPerson`/`readPersonFilmography`/`resolvePersonByKey` answers collected at the same snapshot. For V1 acceptance the caller supplies one snapshot per
// cohort holder (the distinct membership personIds), each fully traversed (`filmographyComplete: true`, no cut page in `partial`); anything less is diagnostic only.
// `snapshot` is {digest, membershipDigest} as computed by the caller over the exact supplied input+membership (`snapshotDigest`/`membershipDigest`, S3): a mismatch
// means the inputs are not the one snapshot they claim to be. `baseline` is the S3 baseline plan (or its {snapshot, membership, manifest.revisions}) and `revisions`
// the live Person revisions read with this snapshot: their difference is reported as `manifest.movedPersons` (per-Person, so a write to a low-revision Person is
// visible — never a catalog MAX), with no finding: writes between baseline and final are the causal delta's business, judged at the final snapshot.
export async function compareParity({input = {}, membership = null, storedClaims, legacyInput = null, legacyCredits = null, facts = null, redirects = null, reader = null, snapshot = null, baseline = null, revisions = null, plan = null} = {}) {
  if (!Array.isArray(input.externalIds)) throw new Error('parity_needs_evidence_mode');
  const findings = [];
  const add = (kind, klass, detail) => findings.push({kind, class: klass, ...detail});
  const persons = records(input.persons).filter(person => person && typeof person.id === 'string');
  const personIds = persons.map(person => person.id);
  const present = new Set(personIds);
  const shadowCredits = records(input.credits).filter(credit => credit && typeof credit.filmId === 'string' && typeof credit.personId === 'string' && typeof credit.role === 'string');
  const legacyPersons = records(legacyInput?.persons).filter(person => person && typeof person.id === 'string');
  const legacyCreditRows = records(legacyCredits ?? legacyInput?.credits ?? shadowCredits);
  const legacy = canonicalPersons({persons: legacyInput ? legacyInput.persons : input.persons, credits: legacyCreditRows, films: legacyInput?.films ?? input.films, decisions: legacyInput?.decisions ?? input.decisions});
  const evidence = canonicalPersons({persons: input.persons, externalIds: input.externalIds, credits: shadowCredits, films: input.films, decisions: input.decisions});
  // The accepted legacy name facts every alias check below judges: the independent legacy population when supplied, never the shadow's own aliases fed back to itself.
  // The legacy projection mapping puts the first name fact in `original` and the rest in `aliases`; both are name facts.
  const aliasPersons = legacyInput ? legacyPersons : persons;
  const nameValuesOf = person => [...(typeof person?.original === 'string' && person.original.trim() ? [{value: person.original}] : []), ...records(person?.aliases).filter(item => item?.kind === 'name' && typeof item.value === 'string')];

  // ---- the S3 verdict over this snapshot (claims parity, owner pendings, spans, lossless facts, plan currency) ----
  const validation = await validateReconciliation(input, membership, {storedClaims, facts, plan});
  for (const check of validation.checks.filter(item => !item.ok)) {
    add('validation_failed', check.name === 'no_pending_owner_same' || check.name === 'no_unexecuted_merge' ? 'incomplete' : 'regression', {check: check.name, detail: check.detail});
  }
  const derived = deriveClaims(input, membership);
  const claims = storedClaims === undefined ? {ok: false, missing: [], extra: [], wrong: [], competing: derived.competing} : {...compareClaims(storedClaims, derived.claims), competing: derived.competing};
  for (const item of derived.competing) {
    // A competing key the resolver also reports as a candidate is a computed ambiguity; the S3 validation already fails an unexplained one.
    const explained = records(evidence.candidates).some(candidate => (candidate.keys || []).includes(item.key));
    add('competing_key', explained ? 'ambiguous' : 'regression', {key: item.key, competingKind: item.kind, personIds: item.personIds});
  }

  // ---- membership completeness against the legacy side ----
  const shadowGroups = new Map();
  for (const recordId of personIds) {
    if (!hasMember(membership, recordId)) continue;
    const personId = personOf(membership, recordId);
    if (!shadowGroups.has(personId)) shadowGroups.set(personId, []);
    shadowGroups.get(personId).push(recordId);
  }
  for (const [personId, recordIds] of [...shadowGroups.entries()].sort(([a], [b]) => text(a, b))) recordIds.sort(text);

  // ---- legacy population coverage: independent legacy inventory against the shadow population and membership ----
  // A legacy-only record (a valid catalog Person with no credit and no shadow row) is invisible to every credit/fact check;
  // only this coverage comparison sees it. Absent = a loss, whether the record never reached the shadow population at all
  // or reached it without a membership. Coverage applies to legacy RECORDS (the record-id namespaces); a minted holder id
  // such as `person:h/...` in the legacy `person` table is a Person, not a record, and is judged by the membership, claim
  // and reader checks instead.
  const LEGACY_RECORD = /^person:(tmdb_actor|tmdb_director|actor|director|role)\//;
  if (legacyInput) {
    for (const person of legacyPersons) {
      if (!LEGACY_RECORD.test(person.id)) continue;
      if (!present.has(person.id)) add('legacy_record_missing_in_shadow', 'loss', {recordId: person.id});
      else if (!hasMember(membership, person.id)) add('legacy_record_unmapped', 'loss', {recordId: person.id});
    }
  } else {
    add('legacy_population_not_supplied', 'incomplete', {});
  }

  // ---- grouping: legacy humans against shadow Persons, explained only by the evidence model ----
  const legacyHumanOf = new Map();
  for (const human of legacy.humans) for (const recordId of human.memberIds) legacyHumanOf.set(recordId, human.id);
  const evidenceHumanOf = evidence.humanOf || {};
  let withoutOwner = null; // the one resolver without owner `same` decisions, computed at most once and only if a split case needs it
  for (const [personId, recordIds] of [...shadowGroups.entries()].sort(([a], [b]) => text(a, b))) {
    const legacyIds = sorted(recordIds.map(recordId => legacyHumanOf.get(recordId)).filter(Boolean));
    const evidenceIds = sorted(recordIds.map(recordId => evidenceHumanOf[recordId]).filter(Boolean));
    if (recordIds.length > 1 && evidenceIds.length > 1) add('shadow_person_spans_evidence_humans', 'regression', {personId, recordIds, evidenceHumanIds: evidenceIds});
    if (legacyIds.length > 1) {
      if (evidenceIds.length === 1) add('legacy_groups_merged', 'expected_dedup', {personId, recordIds, legacyHumanIds: legacyIds, evidenceHumanId: evidenceIds[0]});
      else if (recordIds.length > 1) add('legacy_groups_merged_unexplained', 'regression', {personId, recordIds, legacyHumanIds: legacyIds, evidenceHumanIds: evidenceIds});
    }
  }
  for (const human of [...legacy.humans].sort((a, b) => text(a.id, b.id))) {
    const mapped = sorted(human.memberIds.filter(recordId => hasMember(membership, recordId)).map(recordId => personOf(membership, recordId)));
    if (human.memberIds.length > 1 && mapped.length > 1) {
      const evidenceIds = sorted(human.memberIds.map(recordId => evidenceHumanOf[recordId]).filter(Boolean));
      if (evidenceIds.length > 1) add('legacy_group_split_by_evidence', 'expected_dedup', {legacyHumanId: human.id, recordIds: human.memberIds, personIds: mapped, evidenceHumanIds: evidenceIds});
      else {
        // An evidence join that stands only on owner `same` decisions the shadow has not executed yet is incompleteness (the S3 `pending_owner_same`), not a loss.
        // The test is the one resolver without those decisions: only if it separates the parts was the owner decision the sole bridge between these shadow Persons.
        withoutOwner ??= canonicalPersons({persons: input.persons, externalIds: input.externalIds, credits: shadowCredits, films: input.films, decisions: records(input.decisions).filter(decision => decision?.verdict !== 'same')});
        const parts = new Set(human.memberIds.map(recordId => withoutOwner.humanOf?.[recordId]));
        if (parts.size > 1) add('legacy_group_split_pending_owner', 'incomplete', {legacyHumanId: human.id, recordIds: human.memberIds, personIds: mapped, evidenceHumanId: evidenceIds[0]});
        else add('legacy_group_split_in_shadow', 'regression', {legacyHumanId: human.id, recordIds: human.memberIds, personIds: mapped, evidenceHumanId: evidenceIds[0] ?? null});
      }
    }
  }

  // ---- credits: every legacy credit exactly mirrored in the shadow distinct set; shadow-only credits are the named-source coverage ----
  const shadowCreditSet = new Set(shadowCredits.map(creditOf));
  for (const credit of legacyCreditRows) {
    if (!credit || typeof credit.filmId !== 'string') continue;
    if (!shadowCreditSet.has(creditOf(credit))) add('credit_missing_in_shadow', 'loss', {filmId: credit.filmId, recordId: credit.personId, role: credit.role});
    if (!present.has(credit.personId) && !hasMember(membership, credit.personId)) add('credit_for_unmapped_record', 'loss', {filmId: credit.filmId, recordId: credit.personId, role: credit.role});
  }
  const legacyCreditSet = new Set(legacyCreditRows.filter(credit => credit && typeof credit.filmId === 'string').map(creditOf));
  const shadowOnlyCredits = sorted([...shadowCreditSet].filter(token => !legacyCreditSet.has(token)));
  if (shadowOnlyCredits.length) add('shadow_only_credits', 'expected_coverage', {count: shadowOnlyCredits.length, credits: shadowOnlyCredits.map(token => { const [filmId, recordId, role] = token.split('\n'); return {filmId, recordId, role}; })});

  // ---- aliases and facts: legacy name facts present in the shadow fact rows; nothing lost between the two watermarks ----
  if (facts?.after) {
    const shadowAliases = new Set(records(facts.after.aliases).filter(row => row.kind === 'name').map(row => row.record_id + '\n' + personFold(row.value)));
    for (const person of aliasPersons) for (const alias of nameValuesOf(person)) {
      if (!shadowAliases.has(person.id + '\n' + personFold(alias.value))) add('alias_missing_in_shadow', 'loss', {recordId: person.id, value: alias.value});
    }
  }
  const factComparison = facts ? compareFacts(facts.before, facts.after) : null;
  if (factComparison && !factComparison.ok) add('facts_not_lossless', 'loss', {lost: factComparison.lost, altered: factComparison.altered});
  if (factComparison?.rejected?.length) add('rejected_bridge_rows', 'expected_dedup', {count: factComparison.rejected.length, rows: factComparison.rejected});

  // ---- owner constraints over the shadow grouping ----
  const decisions = records(input.decisions);
  for (const decision of decisions) {
    const pair = records(decision?.personIds);
    if (pair.length !== 2 || pair.some(id => !present.has(id))) continue;
    const [a, b] = pair;
    if (decision.verdict === 'different' && personOf(membership, a) === personOf(membership, b) && hasMember(membership, a)) {
      const nativeA = nativeKey(a), nativeB = nativeKey(b);
      if (nativeA && nativeB && nativeA.scheme === nativeB.scheme && nativeA.value === nativeB.value) add('owner_different_native_key', 'ambiguous', {recordIds: [a, b], key: tokenOf(nativeA.scheme, nativeA.value)});
      else add('owner_different_violated', 'regression', {recordIds: [a, b], personId: personOf(membership, a)});
    }
  }
  const ownerSamePending = [];
  for (const decision of decisions) {
    const pair = records(decision?.personIds).filter(id => present.has(id));
    if (decision?.verdict !== 'same' || pair.length !== 2) continue;
    if (personOf(membership, pair[0]) !== personOf(membership, pair[1])) ownerSamePending.push({recordIds: pair, personIds: pair.map(id => personOf(membership, id))});
  }

  // ---- redirects: a retired id holds nothing, its target holds records, and no chain is served as one hop ----
  if (redirects !== null) {
    const fromIds = new Set(records(redirects).map(row => row.fromId ?? row.from_id));
    const holders = new Set([...shadowGroups.keys()]);
    for (const row of records(redirects)) {
      const fromId = row.fromId ?? row.from_id, toId = row.toId ?? row.to_person_id;
      if (holders.has(fromId)) add('redirect_retired_holds_records', 'regression', {fromId, toId});
      if (!holders.has(toId)) add('redirect_target_unknown', 'regression', {fromId, toId});
      if (fromIds.has(toId)) add('redirect_chain', 'regression', {fromId, toId});
    }
  }

  // Shared indexes, built once (verdicts unchanged): the expected filmography of every Person, the alias facts of every record, the former ids of every target.
  const expectedFilmographyOf = filmographyIndex(shadowCredits, membership);
  const aliasPersonById = new Map(aliasPersons.map(person => [person.id, person]));
  const formerIdsOf = new Map();
  if (redirects !== null) for (const row of records(redirects)) {
    const toId = row.toId ?? row.to_person_id;
    if (!formerIdsOf.has(toId)) formerIdsOf.set(toId, []);
    formerIdsOf.get(toId).push(row.fromId ?? row.from_id);
  }

  // ---- the reader snapshots: membership, former ids, aliases, complete filmography and key resolutions against the shadow facts ----
  // Coverage is judged against the cohort (every holder in the membership), never against what happened to be supplied:
  // a missing holder, an unidentified snapshot, a cut page (`partial.*`, the S7 list caps) or an untraversed filmography is
  // `incomplete` — it blocks `passed` but is never dressed up as a loss or a pass. An empty record list for a holder the
  // membership says has records is a plain membership mismatch.
  const readerPersons = records(reader?.persons);
  const cohortPersons = sorted(personIds.filter(recordId => hasMember(membership, recordId)).map(recordId => personOf(membership, recordId)));
  if (!reader) add('reader_not_supplied', 'incomplete', {cohortPersons});
  const servedPersons = new Set();
  for (const snapshot of readerPersons) {
    const personId = snapshot?.personId;
    if (!personId) { add('reader_snapshot_unidentified', 'incomplete', {}); continue; }
    servedPersons.add(personId);
    const partial = snapshot.partial ?? {};
    const expectedRecords = [...(shadowGroups.get(personId) || [])].sort(text);
    if (partial.records) add('reader_records_partial', 'incomplete', {personId});
    else if (JSON.stringify(sorted(records(snapshot.recordIds))) !== JSON.stringify(expectedRecords)) {
      add('reader_membership_mismatch', 'regression', {personId, expectedRecordIds: expectedRecords, readerRecordIds: sorted(records(snapshot.recordIds))});
    }
    if (partial.externalIds) add('reader_external_ids_partial', 'incomplete', {personId});
    if (redirects !== null && Array.isArray(snapshot.formerIds)) {
      if (partial.formerIds) add('reader_former_ids_partial', 'incomplete', {personId});
      else {
        const expectedFormer = sorted(formerIdsOf.get(personId) ?? []);
        if (JSON.stringify(sorted(snapshot.formerIds)) !== JSON.stringify(expectedFormer)) add('reader_former_ids_mismatch', 'regression', {personId, expectedFormerIds: expectedFormer, readerFormerIds: sorted(snapshot.formerIds)});
      }
    }
    if (Array.isArray(snapshot.aliases) && !partial.aliases) {
      const served = new Set(snapshot.aliases.map(alias => personFold(typeof alias === 'string' ? alias : alias?.value)));
      for (const recordId of expectedRecords) {
        const person = aliasPersonById.get(recordId);
        for (const alias of nameValuesOf(person)) {
          if (!served.has(personFold(alias.value))) add('alias_missing_in_reader', 'loss', {personId, recordId, value: alias.value});
        }
      }
    } else if (partial.aliases) {
      add('reader_aliases_partial', 'incomplete', {personId});
    } else if (!Array.isArray(snapshot.aliases)) {
      add('reader_aliases_not_supplied', 'incomplete', {personId});
    }
    if (!Array.isArray(snapshot.filmography)) {
      add('reader_filmography_not_supplied', 'incomplete', {personId});
    } else if (snapshot.filmographyComplete !== true) {
      add('reader_filmography_incomplete', 'incomplete', {personId});
    } else {
        const expected = expectedFilmographyOf.get(personId) ?? [];
        const expectedByFilm = new Map(expected.map(item => [item.filmId, item.roles]));
        const rowsByFilm = new Map();
        for (const item of snapshot.filmography) if (item && typeof item.filmId === 'string') { if (!rowsByFilm.has(item.filmId)) rowsByFilm.set(item.filmId, []); rowsByFilm.get(item.filmId).push(item); }
        const servedByFilm = new Map([...rowsByFilm.entries()].map(([filmId, rows]) => [filmId, rolesOfFilm(rows, filmId)]));
        for (const item of expected) if (!servedByFilm.has(item.filmId)) add('filmography_missing_film', 'regression', {personId, filmId: item.filmId, expectedRoles: item.roles});
        for (const item of snapshot.filmography) {
          if (!item || typeof item.filmId !== 'string') continue;
          const expectedRoles = expectedByFilm.get(item.filmId);
          if (!expectedRoles) add('filmography_extra_film', 'regression', {personId, filmId: item.filmId});
          else if (JSON.stringify([...records(item.roles)].sort()) !== JSON.stringify([...expectedRoles].sort())) add('filmography_roles_mismatch', 'regression', {personId, filmId: item.filmId, expectedRoles, readerRoles: records(item.roles)});
        }
    }
    for (const error of records(snapshot.filmographyErrors)) {
      add('filmography_noncanonical_film', 'regression', {personId, filmId: error.filmId ?? null, redirectedTo: error.redirectedTo ?? null, code: error.code ?? 'person_filmography_noncanonical'});
    }
  }
  if (reader) for (const personId of cohortPersons) if (!servedPersons.has(personId)) add('reader_coverage_missing', 'incomplete', {personId});
  const readerComplete = Boolean(reader)
    && cohortPersons.every(personId => servedPersons.has(personId))
    && readerPersons.every(item => item?.personId && !item.partial?.records && !item.partial?.formerIds && !item.partial?.aliases && !item.partial?.externalIds && Array.isArray(item.aliases) && Array.isArray(item.filmography) && item.filmographyComplete === true);
  // With `reader.expectedKeys` (token list) the key answers are strict: exactly one well-formed answer per expected key, with the derived state (claimed => resolved to the
  // claim holder, competing => ambiguous, neither => unknown); a missing, duplicate, extra, malformed or wrong-state answer is a regression.
  const expectedKeys = Array.isArray(reader?.expectedKeys) ? new Set(reader.expectedKeys) : null;
  const answered = new Set();
  for (const probe of records(reader?.keys)) {
    if (expectedKeys && (!probe || typeof (probe.scheme ?? probe.key?.scheme) !== 'string' || typeof (probe.value ?? probe.key?.value) !== 'string' || !['resolved', 'ambiguous', 'unknown'].includes(probe.state))) {
      add('key_probe_malformed', 'regression', {key: probe ? tokenOf(probe.scheme ?? probe.key?.scheme, probe.value ?? probe.key?.value) : null, readerState: probe?.state ?? null});
      continue;
    }
    if (!probe) continue;
    // The S7 answer nests the key (`key: {scheme, value}`); a flat {scheme, value} probe is accepted too.
    const probeScheme = probe.scheme ?? probe.key?.scheme;
    const probeValue = probe.value ?? probe.key?.value;
    if (typeof probeScheme !== 'string') continue;
    const key = tokenOf(probeScheme, probeValue);
    const claimed = derived.claims[key] ?? null;
    const competing = derived.competing.find(item => item.key === key);
    if (expectedKeys) {
      if (!expectedKeys.has(key)) { add('key_probe_unexpected', 'regression', {key}); continue; }
      if (answered.has(key)) { add('key_probe_duplicate', 'regression', {key}); continue; }
      answered.add(key);
      const expectedState = claimed ? 'resolved' : competing ? 'ambiguous' : 'unknown';
      if (probe.state !== expectedState) { add('key_resolution_mismatch', 'regression', {key, readerState: probe.state, expectedState, readerPersonId: probe.personId ?? null, derivedPersonId: claimed}); continue; }
    }
    if (probe.state === 'resolved') {
      if (claimed !== probe.personId) add('key_resolution_mismatch', 'regression', {key, readerPersonId: probe.personId ?? null, derivedPersonId: claimed});
    } else if (probe.state === 'ambiguous') {
      if (!competing) add('key_resolution_mismatch', 'regression', {key, readerState: 'ambiguous', derivedPersonId: claimed});
      else add('key_ambiguous', 'ambiguous', {key, competingKind: competing.kind, personIds: competing.personIds});
    } else if (probe.state === 'unknown') {
      if (claimed) add('key_resolution_mismatch', 'regression', {key, readerState: 'unknown', derivedPersonId: claimed});
      else add('key_unknown', 'unknown', {key, native: probe.native === true});
    } else if (probe.state) {
      add('key_resolution_unknown_state', 'unknown', {key, readerState: probe.state});
    }
  }
  if (expectedKeys) for (const key of expectedKeys) if (!answered.has(key)) add('key_probe_missing', 'regression', {key});

  // ---- the snapshot identity: the supplied digests must be the digests of the supplied inputs, and the S3 baseline
  // manifest reports per-Person revision movement (a write to a low-revision Person is visible by name; a catalog MAX
  // would hide it). There is no global revision counter and none is invented here. ----
  const computedDigest = await snapshotDigest(input);
  const computedMembership = await membershipDigest(input, membership);
  const digestsComplete = typeof snapshot?.digest === 'string' && typeof snapshot?.membershipDigest === 'string';
  const snapshotMatch = snapshot && digestsComplete ? snapshot.digest === computedDigest && snapshot.membershipDigest === computedMembership : null;
  if (!snapshot) add('snapshot_not_supplied', 'incomplete', {});
  else if (!digestsComplete) add('snapshot_digests_incomplete', 'incomplete', {});
  else if (!snapshotMatch) add('snapshot_mismatch', 'regression', {suppliedDigest: snapshot.digest ?? null, computedDigest, suppliedMembership: snapshot.membershipDigest ?? null, computedMembership});
  const baselineRevisions = baseline?.manifest?.revisions ?? baseline?.revisions ?? null;
  const manifest = baseline ? {
    baselineSnapshot: baseline.snapshot ?? null,
    baselineMembership: baseline.membership ?? null,
    movedPersons: baselineRevisions && revisions ? sorted([...new Set([...Object.keys(baselineRevisions), ...Object.keys(revisions)])].filter(id => baselineRevisions[id] !== revisions[id])) : null,
  } : null;
  const factsComplete = Boolean(facts?.before && facts?.after);
  if (!facts) add('facts_not_supplied', 'incomplete', {});
  else if (!factsComplete) add('facts_incomplete', 'incomplete', {});

  const ordered = findings.sort((a, b) => FINDING_CLASSES.indexOf(a.class) - FINDING_CLASSES.indexOf(b.class) || text(a.kind, b.kind) || text(JSON.stringify(a), JSON.stringify(b)));
  const ok = !ordered.some(finding => FAILING.has(finding.class));
  const byClass = Object.fromEntries(FINDING_CLASSES.map(klass => [klass, ordered.filter(finding => finding.class === klass)]));
  return {
    version: PARITY_VERSION,
    ok,
    passed: ok && validation.ok && validation.complete && Boolean(legacyInput) && snapshotMatch === true && factsComplete && readerComplete,
    complete: validation.complete,
    validation: {ok: validation.ok, checks: validation.checks.map(check => ({name: check.name, ok: check.ok})), failed: validation.checks.filter(check => !check.ok).map(check => check.name)},
    snapshot: {digest: computedDigest, membershipDigest: computedMembership, supplied: snapshot ? {digest: snapshot.digest ?? null, membershipDigest: snapshot.membershipDigest ?? null} : null, match: snapshotMatch, validationSnapshot: validation.snapshot},
    manifest,
    legacy: {supplied: Boolean(legacyInput), persons: legacyPersons.length},
    reader: {supplied: Boolean(reader), cohortPersons, complete: readerComplete},
    claims: {ok: claims.ok, missing: claims.missing, extra: claims.extra, wrong: claims.wrong, competing: claims.competing},
    facts: factComparison ? {ok: factComparison.ok, lost: factComparison.lost.length, altered: factComparison.altered.length, added: factComparison.added.length, rejected: factComparison.rejected.length} : null,
    groups: {legacyHumans: legacy.humans.length, evidenceHumans: evidence.humans.length, shadowPersons: shadowGroups.size, records: persons.length},
    credits: {legacy: legacyCreditRows.length, shadowDistinct: shadowCreditSet.size, shadowOnly: shadowOnlyCredits.length},
    candidates: records(evidence.candidates).map(candidate => ({reason: candidate.reason, keys: candidate.keys || [], personIds: candidate.personIds || [], humanIds: candidate.humanIds || []})),
    issues: records(evidence.issues),
    ownerSamePending,
    findings: ordered,
    summary: Object.fromEntries(FINDING_CLASSES.map(klass => [klass, byClass[klass].length])),
  };
}
