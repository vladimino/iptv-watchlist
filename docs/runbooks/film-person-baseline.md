# Film/Person baseline: parity ledger, bounded import and the `prepared` gate

> **HISTORICAL RECORD — NOT EXECUTABLE (AIR-1064, 23 December 2026).** The steps below that read or take the projector window or the projector `enrichment` lease describe applied or completed operations. The window is retired from runtime code; do not run these steps against production.

> **Retired tooling (AIR-537 slice 2, 18 Nov 2026).** `src/film-person-baseline.js`, `src/film-person-cutover-minimum.js`, `src/film-person-cutover-accepted.js`, `scripts/film-person-capture.mjs`, `scripts/film-person-cutover-run.mjs` and `scripts/film-person-connector-run.mjs`, with their tests, were removed from the repository; production Film/Person is `d1`/`open`. Everything below is a historical record of the migration design and is **not executable**; source links below point at the last commit before removal (`0273c7e`). Retained: `readMarker`, `transitionAuthority`, the `open`/`held` fences, the read-only preflights (`scripts/film-person-0019-preflight.mjs`, `0020-preflight`, `film-person-e6-measure.mjs`). See the [slice 2 ledger](../evidence/d1-migration/air-537-film-person-operator-tooling-retirement-2026-11-18.md).

**Role:** the procedure and the tooling of [AIR-373](https://trello.com/c/ugu3sQmp) stage A for the baseline of canonical Film/Person ([ADR 0099](../adr/0099-canonical-film-person-d1-authority.md), C6a): how D1 is proven equal to the state derived from R2, how a difference is repaired, and what must be true before the baseline row can be recorded as verified and before the marker may leave `r2`. The schema steps are in [the schema preflight runbook](film-person-schema-preflight.md). **This page authorizes nothing:** the R2 snapshot export, the bounded baseline import, recording the baseline and the `r2` to `prepared` move are each a separate, operation-specific owner decision with its own readback. The module is inactive: it is not bundled and no Worker route, job or cron calls it.

Tooling: [`src/film-person-baseline.js`](https://github.com/vladimino/iptv-watchlist/blob/0273c7edc73f4adcb01ade2576c5f1c4024234e2/src/film-person-baseline.js), tested by `tests/film-person-baseline.mjs` on fixtures and the sqlite stand-in (no Worker, R2 or production access).

## What is built (stage A)

| Part | What it does |
| --- | --- |
| Parity ledger (`buildParityLedger`) | Compares an expected side with the actual D1 side per class (`film`, `person`, external ids with trust, aliases, credits, owner/reviewed localization, watchlist membership, redirects, TMDB retirements, rated admissions, retention, owner-review links, projector keys): counts, order-independent sha256 digests, differences `missing` / `extra` / `differs`. Lists name keys only (never a title, name or payload) and are bounded (200) with a truncated flag; the planner still gets every difference. Deterministic: one input, one ledger digest. |
| Explanations | A difference is **explained** only by a per-class, per-side rule (`DEFAULT_EXPLANATIONS`) or by an owner exception (class C) that carries a reason and the approving owner; an exception without both is ignored and counted. The rules: a D1-only TMDB credit in the role of its id on a watchlist Film; the rows of a Person explained by **verified AIR-286 provenance** or by an owner Person exception (see below); Films kept by retention or a rated admission. No default rule explains a missing or differing row, so a differing owner localization is never explained, and **a Person without a projector key is not explained by being unkeyed**. |
| Encoding contract (`VALUE_COLUMNS`, `encodeValue`) | One canonical encoding of every class value, used by both the expected side (`expectedFromInputs`, owner extras) and the D1 reader: a JSON array of the class's value columns in a fixed order, integers coerced (booleans to 0/1), absent text as `null`; a class with no value column (`filmAlias`, `personAlias`, `watchlist`) is `[]`. `encodeValue` throws `baseline_encoding` on a wrong shape. The test seeds the sqlite stand-in with the rows `expectedFromInputs` implies, reads them back and requires a ledger with zero differences and zero unexplained, then mutates one row per class and requires exactly that class to differ. |
| D1 reader (`readD1State`, `readStableCut`) | Keyset pages (default 500 rows, at most 400 queries per call) with a resumable state; an optional table that does not exist (for example a schema below 16) makes its class **unavailable**, never empty. `readStableCut` is the baseline read; see **The read cut**. |
| Delta plan (`planReconciliation`) | From the unexplained differences: one Film unit per missing or differing Film and People groups of 25 (the projector's own batch sizes). Extras and the classes the projector does not own (redirects, retirements, admissions, retention, owner links, projector keys) are listed for an owner decision and are **never applied by the importer**. Each unit carries the digest of the D1 rows it was planned against. |
| Importer driver (`runImport`) | Applies a unit through an **injected writer** (in production the projector's repository under the projector's lease and fence, as the since-deleted `scripts/d1-projection-seed.mjs` did with a seed lease; the fenced AIR-367..370 mutations are for the open state and are not used). A write-ahead checkpoint is saved before and after each unit; a unit whose D1 rows changed since the plan is skipped as stale; the marker and the lease are re-read before each unit; an unknown outcome is settled by readback and never retried blindly (one re-apply, only after a readback that says not applied); a lost lease stops the run with the unit still in flight; a crash at any save point resumes by readback without applying a unit twice. |
| Gate and recorder (`baselineGate`, `markBaselineLoading`, `recordBaselineVerified`) | The gate passes only when the ledger is complete, the read was consistent, the source identity is a verified sha256 digest, every class was compared, nothing is unexplained and the ledger digest still matches its content. Recording runs in **one batch** that proves the marker is `r2` / `open` at the expected generation, moves `film_person_baseline` empty or loading to verified with the ledger digest as the reference (through the triggers of migration 0013), and never moves the marker. This strict path is the default and is unchanged; the recorder also has one explicit, versioned path for a `cutover_minimum` ledger, see [Recording paths](#recording-paths-and-the-measuring-run-offline-code-nothing-executed). |

`expectedFromInputs` turns the projector's own view (`enrichmentInputs`) into the expected classes, so the expected side is what the projector would write. The caller derives the classes the view does not carry (retirement, admission, retention, owner links, redirects, projector keys) from the same sources.

## The read cut (what "consistent" means here)

D1 offers no snapshot isolation across statements, so two reads of the marker are not a snapshot. `readStableCut` combines two things and is honest about the rest:

1. **The projector's lease.** It acquires the `enrichment` lease in `projection_run` with the projector's own SQL before reading, renews it at every page, checks at every page that the row still names it (holder and `started_at`), and releases it in a `finally`. A live foreign lease means nothing is read (`lease_unavailable`); a taken or lost lease aborts (`lease_lost`). While it is held the projector cannot write: in `r2` and `prepared` the enrichment projector is the only canonical Film/Person writer (the fenced AIR-367..370 writers are for the open state and dormant).
2. **A content witness.** Per table: row count and the maximum of `updated_at` / `projected_at` / `revision` and the like, taken at the start, again for the table just read at every page boundary and for every table at the end. Any difference refuses the read as `unstable_cut:<table>`. Marker and baseline row are compared at the start and the end (`marker_moved`, `baseline_changed`).

**What the cut does not cover.** A writer that does not take the projector lease is caught only by the witness, which is a fingerprint, not proof: it misses a write that leaves every witnessed aggregate unchanged, or a change reverted between two witnesses. One-off owner operations (the AIR-286 credits script, owner-review writes, Admin routes) do not take the lease. The measurement is therefore valid for the moment of the read only, and the baseline must be read with those operations quiet. Production liveness of this path against the real projector repository is unmeasured (tests inject the writer and use the stand-in).

**Person provenance.** A Person with no projector key is D1-only by construction only if it is an AIR-286 Person (`scripts/tmdb-watchlist-credits.mjs`). `verifyAir286` accepts one only when all hold: id `person:tmdb_director/<n>` or `person:tmdb_actor/<n>`; `role_id` equal to the id without `person:`; contract version 1; exactly one alias of kind `name` whose provenance is exactly `{"source":"tmdb","task":"AIR-286"}` (the marker the writer leaves; a missing alias, a missing or empty provenance or a different marker is **not proof**: the real script can create an unnamed Person without an alias (`needsName`, `unnamedPersons`), which is a legitimate unresolved case that has **no automatic proof** and needs an owner exception or a receipt); no external ids and no dimensions; at least one credit, each in the role of the id on a watchlist Film (a Film with a Letterboxd id or a watchlist row). Anything else stays unexplained and the gate stays closed. The owner may instead list a Person id in an exception (id, reason, approving owner); it explains exactly that id (and only when the Person exists in D1 without a projector key), never another Person's child rows.

## What each production step still needs

Nothing below is done by this stage; each is a separate owner GO after the previous one is proven.

1. **Projector liveness.** A stalled projector makes any parity measurement stale at once. The read-only liveness evidence ([baseline inventory](../evidence/d1-migration/air-373-baseline-inventory-2026-11-08.md)) shows sustained starvation (no write since 02:38 UTC on 8 Nov; no Film since 5 Nov); its fix is a separate task and a dependency of the baseline, not of this tooling.
2. **R2 snapshot export (read-only).** The expected side needs a consistent fenced snapshot ([export procedure](r2-snapshot-export.md)); it is taken after the tooling and the read-consistency conditions are ready, so it is not stale on arrival.
3. **Measured ledger.** Build the expected side from the snapshot, read D1 consistently, build the ledger, review every unexplained difference and every owner exception with the owner.
4. **Bounded baseline import.** Only for the units of a ledger that cannot be left to the projector, through the projector's writer and lease, resumable, with a readback of every unit; a fresh ledger afterwards must show zero unexplained differences.
5. **Recording the baseline.** `markBaselineLoading` at the start and `recordBaselineVerified` with the passing ledger, on the path the owner named for that GO (strict by default, or the explicit `cutover_minimum` path; see [Recording paths](#recording-paths-and-the-measuring-run-offline-code-nothing-executed)).
6. **`r2` to `prepared`.** `transitionAuthority` from the generation read, only against a verified baseline; the projector stays the only canonical writer in `prepared`. Recovery before activation is the reversible `prepared` to `r2` move.

## Boundaries

A passing gate is evidence, not a permission, and a ledger digest names one measurement: a later write by the projector or a producer makes it stale. Unmeasured by this stage: the real expected side (R2), per-entity hashes of production, the class-C exceptions and the real counts. The producer writes no fenced mutation covers yet ([AIR-371 evidence](../evidence/d1-migration/air-371-producer-routing-offline-2026-11-07.md)) block the cutover, not this baseline. A code rollback reverts neither the baseline row nor any D1 row.

## Stage B: the narrow projector-input capture (offline code, nothing executed)

**Decision.** On 10 Nov 2026 the owner chose option A for [AIR-373](https://trello.com/c/ugu3sQmp): measure the parity ledger from a **narrow snapshot of the projector's own inputs**, not from a full bucket export. That decision covers offline development only. It is not a GO for any production R2 GET or HEAD, any D1 read or lease, baseline writes, migrations, flags, cron, Tasks or `r2` to `prepared`.

Tooling: [`scripts/film-person-capture.mjs`](https://github.com/vladimino/iptv-watchlist/blob/0273c7edc73f4adcb01ade2576c5f1c4024234e2/scripts/film-person-capture.mjs), tested by `tests/film-person-capture.mjs` (synthetic data, the sqlite stand-in and a fake read-only S3 server on loopback) and `tests/film-person-capture-mutation.mjs` (37 mutants, each removing one guard; every one must be killed). **Inactive:** the file is not bundled (`build.mjs` does not list it), no Worker imports it, nothing calls it, and importing it has no side effect. It reuses the stage A toolkit (`readStableCut`, `expectedFromInputs`, `buildParityLedger`) and the projector's real code (`enrichmentStore`, `enrichmentInputs`, the `LifecycleReader` view through a vm loader like the since-deleted projection seed's, `OwnerReview.applyViewOverlay`); it adds no second model of authority and no second view builder.

### The allowlist (one constant, `ALLOWLIST`)

Derived from `d1EnrichmentStore` in `src/d1-enrichment.js`; a test fails when the loader names a key the allowlist lacks or an allowlist key is not found in the code. There is no bucket listing and no prefix scan; a key outside the list (or a generation key of another run) is refused before any request is built (`key_not_allowlisted`).

| Id | Key | Required | D1 gate that can reroute it | Missing / malformed |
| --- | --- | --- | --- | --- |
| `discoveryLease` | `epg/resolver-lease.json` | no | none (read as the projector reads it) | absent is fine; a live `expiresAt` refuses `writer_active:discoveryLease`; malformed refuses |
| `sync` | `sync.json` | no | none | a stage `metadata` or `epg` updated within 15 minutes refuses `writer_active:sync` |
| `publishedPointer` | `epg/published-generation.json` | yes | `published_epg_authority` d1/open: not requested, the run comes from the D1 row | `missing:` / `malformed:` (phase `published`, safe run id) |
| `watchlist` | `watchlist.json` | yes | same | `missing:` / `malformed:` |
| `programme` | `epg/generations/{runId}/programme.json` | yes | same | `missing:` / `malformed:`; the run id must match a strict pattern |
| `metadata`, `titles`, `people` | `metadata.json`, `titles.json`, `people.json` | yes | none | `missing:` / `malformed:` |
| `catalog` | `epg/generations/{runId}/discovered-films.json` | yes | `discovery_authority` d1/open: read from D1 through `DiscoveryAuthority.routeRead`, no R2 copy; held means unknown | `missing:` / `malformed:` or `generation_pending` |
| `resolution` | `epg/discovery-resolution.json` | yes | same | same |
| `diary` | `letterboxd/diary/history.json` | no | none | absent is fine; malformed refuses |
| `retirements` | `identity/tmdb-retirements.json` | no | none | absent is fine; a present but invalid object refuses (`retirements_invalid` when the view is built) |
| `viewIndex` | `enrichment/view-index.json` (retired and stale: no Worker writes it any more; a new capture needs a D1-derived input, which this offline tool does not provide) | no | none | absent admits nobody, as in the projector |
| `verifiedFilms` | `letterboxd/admissions/verified-films.json` | no | none | absent admits nobody; otherwise `schemaVersion` 1 and a `films` record, else `malformed:` |
| `ownerMirror` | `admin/owner-reviews.json` | no | `owner_review_authority` mode d1: not requested, read by `OwnerReview.readFenced` | `malformed:` when present with a wrong shape |

The projector treats a malformed fence object (`discoveryLease`, `sync`) as absent; the capture refuses it. That is stricter, never looser. The D1-derived inputs (`D1_DERIVED`) are read by the projector's own readers (`PublishedEpg.authoritativeSnapshot`, `DiscoveryAuthority.routeRead`, `OwnerReview.readFenced`) behind a guard that lets one read-only `SELECT` through and refuses every other statement; their bucket refuses every read. The metadata cache (`film_metadata`) is not an input: the projector writes it, and the stage A witness covers it. `tmdb_retirement_current` (migration `0016`) is the **actual** side of the retirement class; the expected side comes from `identity/tmdb-retirements.json`.

### Capture protocol and manifest

1. **D1 gate, before** (read-only `SELECT`s, `GATE_STATEMENTS`): schema version, `film_person_authority`, `film_person_cas`, `film_person_baseline`, the `enrichment` row of `projection_run`, `projector_window` (migration `0018`), `discovery_authority` (generation), `discovery_lease`, `published_epg_authority`, `owner_review_authority`; plus the stage A content witness (`readWitness`). Refusals before any R2 request: schema other than 18, marker not `r2`/`prepared` and `open`, fence not 1, a live projector lease, a live window, a live discovery lease, a held discovery or published cutover, an unknown authority mode, owner writes held.
2. **R2, per allowlisted key:** `HEAD` (ETag, size), `GET` with `If-Match` and `Accept-Encoding: identity`, `HEAD` again; sha256 of the bytes; a size over the cap (`MAX_OBJECT_BYTES`, `MAX_TOTAL_BYTES`) refuses before the `GET`; a missing required object, malformed JSON or a wrong shape refuses. The client is the read-only client of `scripts/r2-snapshot-export.mjs` (it can only build `GET` and `HEAD`).
3. **D1-derived inputs** through the guarded readers, each recorded by generation and digest.
4. **D1 gate and witness, after;** then every ETag once more by `HEAD` (the projector's own `etagRecheck`, now after the D1 reads).
5. **Manifest** (`manifestVersion` 1): source identity (bucket only, no account id), the allowlist digest, the run id, the D1-routed inputs, per key `{state: present|absent, etag, size, sha256, role}`, the D1 gate before and after, the witness before and after, the digest of the whole (no timestamp inside it, so two captures of the same state have the same digest) and `notCovered`. Raw objects are held by the caller and checked against the manifest (`verifyManifest`) before use.
6. **Resume** (`checkpoint`, `maxKeys`): a checkpoint is used only when the D1 gate is unchanged, the allowlist digest is the same and every stored key is still at its stored ETag; otherwise it is discarded whole and the capture starts again. One manifest never mixes two cuts.

Every failure is a stable reason and fails closed: `missing:<id>`, `malformed:<id>`, `size_cap:<id>`, `etag_changed:<id>`, `etag_changed_after:<id>`, `probe_failed:<id>`, `probe_malformed:<id>`, `gate_unreadable:<id>`, `marker_moved`, `baseline_moved`, `fence_moved`, `discovery_generation_moved`, `published_moved`, `witness_moved`, `projector_lease_live`, `window_live`, `writer_active:<id>`, `key_not_allowlisted`, `d1_statement_refused`, `r2_read_in_d1_derived`.

### What "the cut" is, and what it is not

The cut is: each R2 object at one ETag across two or three `HEAD`s and a conditional `GET`; the D1 gate rows and the witness equal before and after the reads; and, for the D1 side of the parity run, the stage A stable cut (the projector's lease, renewed per page, plus the witness). **Equal R2 ETags alone do not prove a consistent snapshot across R2 and D1:** they prove only that an object did not change between two requests. The cut does not cover writers that bypass the projector lease (owner operations, Admin routes, the AIR-286 credits script) beyond what the witness fingerprints, and it does not cover inputs that move between the R2 reads and the D1 reads, or a D1-owned input that changes after its read and before the stage A cut. The capture itself holds no lease (it writes nothing), so the projector can run while it reads. A report that says "consistent" says only that every guard held; it is a measurement of one moment, not a proof.

**Source identity (parity must still describe the captured D1).** The manifest records the D1 gate at capture (`d1.after`). `runParity` reads a fresh gate before the cut and again after it and refuses on ANY difference in the identity fields: schema version, marker mode / cutover / generation, fence, baseline state and reference, Discovery authority (mode, cutover, generation, programme and published run ids), published EPG authority (mode, cutover, generation, run id) and owner-review authority (mode, generation, writes). The reason names the field, never a value: `d1_identity_moved:<field>` before the cut, `d1_identity_moved_after_cut:<field>` after it. A live projector lease, live window or live Discovery lease is refused before the cut (`projector_lease_live`, `window_live`, `discovery_lease_live`). Leases and windows are not identity.

**Derived payloads are bound to the manifest.** Every payload routed from D1 (`publishedEpg`, `discoveryCatalog`, `discoveryResolution`, `ownerReviews`) must match its recorded sha256, over a canonical serialization with sorted object keys, and its recorded source generation / run id (published generation and run id, owner-review generation), before the view is built. A recorded payload that is missing, a supplied one the manifest does not record, a route the manifest closes, or a digest or identity that differs refuses with `derived_invalid:derived_digest|derived_missing|derived_extra|derived_identity|derived_route_mismatch:<name>`, before any D1 read.

**Still not covered:** the D1-derived inputs are read once, at capture; the parity cut re-proves only their recorded identity and generations, not that no row changed inside one generation; writers that bypass the lease and the witness are invisible; R2 and D1 are never one atomic snapshot.

### Parity run and report

`runParity` takes a verified manifest, builds the expected classes with the projector's real view, reads D1 with `readStableCut` (the one D1 write of a parity run: the lease row), re-checks every ETag after the D1 cut (`etag_changed_after_cut:<id>`), builds the ledger and a report: coverage per class (expected and actual counts, missing / extra / differs, explained / unexplained, class digests), the ledger digest and the report digest. `ownerLink` (identity link and state classified by the D1 writer) cannot be derived offline and is reported **unavailable**, so the ledger is incomplete and `baselineGate` stays closed. The report's source is never `verified`: **a stage B report can never record a baseline**, and it says so (`measurement: true`, `authorizes: nothing`). Reports carry counts and 12-hex hashes only, never an id, title or name.

### Diagnostics (never automatic exceptions)

They classify and count; none is an exception and none changes the ledger. **They are a separate observation** (`diagnostics.cut = 'separate_observation'`): they run after the stage A cut released its lease. The witness is read before the cut and after the diagnostics reads; `diagnostics.stable` is `false`, and the note says so, when D1 moved in between, in which case they describe another state than the ledger. An exception keeps the existing owner shape (`class`, `key`, `reason`, `approvedBy`).

- **(a) Person keys stored in D1 and absent from the view** (`diagnosePersonKeys`; 48,807 keys against 48,804 view people on 10 Nov 2026). Candidate cause, first match wins: `key_without_person_row`, `renamed_id` (the view holds another id with the same `role_id`), `merged_or_deduplicated` (an external id the view assigns to another Person), `retired` (all credits on retired or redirected Films), `removed_from_sources`.
- **(b) The fifth redirect** (`diagnoseRedirects`; five `film_redirect` rows written in one batch at 2026-11-10T02:00:42Z against four owner-confirmed retirements). Each redirect: `expected_redirect`, `corresponds_to_retirement` or `no_expected_source`, with its batch time; and the retirements that have no redirect.
- **(c) Changed Films a complete run does not write** (`diagnoseChangedFilms`; `retainedFilms` reason `duplicate_film_retained`). A Film whose change key differs from `projection_state`: `retained_duplicate` (an expected redirect whose old Film D1 still holds, with prediction facts, using the projector's own SQL `factsSql`, drift-tested against `src/canonical-repository.js`), `changed_but_unwritten` (the same without facts) or `other`.

### Stage B production GO PLAN (plan, not executed, authorizes nothing)

This section is a plan for a later owner decision. It authorizes no read and no write.

- **Allowlist:** exactly `ALLOWLIST` above; no bucket listing or export; the D1-routed inputs only through the guarded readers.
- **Credential:** only the read-only, bucket-scoped `R2_SNAPSHOT_*` set, loaded as the [`iptv-credentials` skill](../../.claude/skills/iptv-credentials/SKILL.md) describes and never printed. `R2_INSTALL_*` (the writer key) is never used.
- **Order and guards:** the D1 gate read first (a refusal means no R2 request at all), then the capture of the manifest, then the D1-derived reads, then the gate and ETags again; the parity run (stage A cut, the projector lease) only as a separate step after the manifest verifies.
- **Maximum volume (from the code):** at most 15 R2 keys, each at most four requests (`HEAD`, `GET`, `HEAD`, final `HEAD`), no list request; about 10 gate `SELECT`s and one witness set (about 20 aggregates) before and after, plus the paged D1-derived reads. Refusal caps: 64 MiB per object and 512 MiB in total (thresholds, not measurements). Stage A cut: pages of 500 rows, a lease term of 10 minutes, at most 5,000 pages; by arithmetic on the 10 Nov counts (about 9.3k Films, 49.8k Persons, 98k credits) that is on the order of a few hundred page queries. **Real object sizes, request latency, D1 time and the metadata size are unmeasured.**
- **STOP conditions:** any reason above; a live foreign lease or window; an authority marker, schema, baseline or generation that moved; an ETag that changed; a size over a cap; any HTTP status other than 200, 404 or 412; any attempt to build a request that is not a `GET` or `HEAD` of an allowlisted key; a rate or quota error. On STOP nothing is retried automatically and the owner decides.
- **Bans:** no bucket export, no listing, no mutation of R2 or D1 except the one stage A lease row of a parity run, no flag, cron, Task, migration, marker or baseline write, no `r2` to `prepared`.
- **Measured parity report:** the report fields above (coverage, hashes, missing / extra / differs, explained / unexplained, the three diagnostics, `notCovered`), published only as sanitized evidence under `docs/evidence/d1-migration/`, with no id list and no payload.

## The `cutover_minimum` gate (offline code, nothing executed)

**Decision.** The coordinator's decision of 10 Nov 2026 for [AIR-373](https://trello.com/c/ugu3sQmp): a **separately named, versioned** gate, `cutover_minimum` version 1 ([`src/film-person-cutover-minimum.js`](https://github.com/vladimino/iptv-watchlist/blob/0273c7edc73f4adcb01ade2576c5f1c4024234e2/src/film-person-cutover-minimum.js), tested by `tests/film-person-cutover-minimum.mjs` and `tests/film-person-cutover-minimum-mutation.mjs`, 53 mutants, every one killed). It returns `{pass, accepted, notProved, reasons}`. It is **inactive** (not bundled, no Worker imports it, it reads no R2 or D1) and it **records nothing**.

- **The strict `baselineGate` is unchanged.** It still fails a ledger whose `ownerLink` class is unavailable, and it is still the only gate the default path of `recordBaselineVerified` consults, so a `cutover_minimum` ledger is refused there (`baseline_gate_failed`). The recorder consults this gate only on its explicit, versioned path ([Recording paths](#recording-paths-and-the-measuring-run-offline-code-nothing-executed)). A baseline can only be recorded by a separate, owner-approved production step; a pass of this gate is evidence for that decision, not a permission, and the Stage B report still reports `verified:false` and never records.
- **Fifteen classes checked fully:** film, person, filmExternalId, personExternalId, filmAlias, personAlias, credit (ordinals included), filmLocalization, personLocalization (owner-effective), watchlist, redirect, retirement, ratedAdmission, retention and projectionKey. An unavailable class, one unexplained difference, an incomplete input or an inconsistent cut fails.
- **`ownerLink`:** only the values `identity_link` and `identity_state` are excluded. The existence and identity of each `owner_review_entry` by `(kind, source_key)`, their count and the manual owner-review facts (a count and a digest read before and after the cut) stay mandatory, and the owner-review authority must be `d1` with a generation. When the expected keys can be reconstructed independently, a missing or extra key fails. When they cannot, the gate does **not** call the D1 key list source parity: it checks that the authoritative entries were preserved (keys, count, facts unchanged) and lists `owner_review_keys_not_source_parity` in `notProved`. An unknown expected set is never declared equal to the actual one.
- **The only waiver** is `ownerLink` / `link_values`, bound to the AIR-373 owner decision of 2026-11-10. `OWNER_LINK_WAIVER` pins the exact id, decision text, class, scope and approver in code, and a candidate is accepted only when deeply equal to it. A free-text decision, an arbitrary `approver: 'owner'`, another scope or class, an extra field or a duplicate creates no permission (`waiver_not_permitted`). The exact waiver, `accepted` and `notProved` are inside the ledger and its `cutoverDigest`; a change without a recomputed digest fails (`cutover_digest_mismatch`, `digest_mismatch`), and a forged waiver with a recomputed digest still fails against the pinned constant.
- **`source_unverified` is not bypassed.** The synthetic offline Stage B capture (`verified:false`) cannot pass. Only a real, successful bounded capture and parity after a separate owner GO can give a verified source, and the gate then also requires the confirmed R2 manifest digest and ETags (unchanged), the D1 identity before and after (unchanged generation, marker, published and owner identity), the witness (unchanged), a held fence with no lease loss, a complete probe and a consistent read. Any detected change, lost fence or lease, or incomplete probe fails.
- **Not proved, always listed:** `r2_d1_not_atomic_snapshot` (R2 and D1 are not read in one mathematically atomic snapshot; the ETag, identity and witness checks detect a change but do not make the two reads one instant), `owner_link_values_not_compared`, `baseline_recording_needs_separate_owner_approved_production_step`, and `owner_review_keys_not_source_parity` when the expected keys were not reconstructed.
- **Bans unchanged:** no production access, no flag, cron, Task, migration, marker or baseline write, no `r2` to `prepared`. The producer wiring and the AIR-371 gaps stay out of scope.

## Recording paths and the measuring run (offline code, nothing executed)

**Decision.** The coordinator's decision of 10 Nov 2026 for [AIR-373](https://trello.com/c/ugu3sQmp) closes two gaps of the merged code: the recorder could not record a `cutover_minimum` ledger at all, and no run could carry a checkable `verified:true`. Both are offline code. **Nothing here was executed against production and this section authorizes nothing.**

### The two recording paths of `recordBaselineVerified`

`recordBaselineVerified(env, {ledger, expectedGeneration, at, path})` ([`src/film-person-baseline.js`](https://github.com/vladimino/iptv-watchlist/blob/0273c7edc73f4adcb01ade2576c5f1c4024234e2/src/film-person-baseline.js), tested by `tests/film-person-cutover-record.mjs`). The caller chooses the path; the ledger never does.

| Path | How it is requested | Gate consulted | Reference written to `film_person_baseline.reference` |
| --- | --- | --- | --- |
| strict (unchanged) | `path` omitted, or `RECORDING_PATHS.strict` = `{gate:'strict', version:1}` | `baselineGate` only | the bare 64-hex ledger digest, as before |
| `cutover_minimum` version 1 | `path` deeply equal to `RECORDING_PATHS.cutover_minimum` = `{gate:'cutover_minimum', version:1}` | `cutoverMinimumGate` only | `cutover_minimum/v1:<cutoverDigest>` |

- **No fallback in either direction.** A ledger that fails the requested gate is refused (`baseline_gate_failed`, with the gate's reasons) even when the other gate would pass it. Any other `path` value (a string, another version, an extra field, `null`) is `baseline_path_invalid` before any gate or read; it does not become the strict path.
- **No new waiver.** The explicit path accepts exactly what `cutoverMinimumGate` accepts: the one pinned `OWNER_LINK_WAIVER`. A free-text decision, another class, scope or approver, a missing or a second waiver is refused, also when the ledger digests were recomputed.
- **`source_unverified` is never recorded.** Both gates refuse a ledger whose source is not `verified:true` with a sha256 digest, so no path records one.
- **Bound to its generation.** On the explicit path the ledger must have been measured with the marker `r2` at the generation it is recorded at (`ledger_generation_mismatch` otherwise); the marker must still be `r2` / `open` at that generation when the batch runs (`baseline_marker_not_r2`).
- **Idempotent, and never silent.** A replay with the same ledger finds the row verified with the same reference and writes nothing (`already: true`). A different ledger over a verified baseline is refused on both paths and in both directions (`baseline_state_changed`). When the batch fails in transit (`film_person_unavailable`) the outcome is unknown: the next call reads the row, returns `already: true` if the write had landed and records once if it had not. Every refusal leaves the row as it was.
- **It never moves the marker.** `r2` to `prepared` stays a separate step.

**What the reference identifies, and the limit.** Migration `0013` gives `film_person_baseline` only `state` and `reference` (free text), and this change adds no migration. The gate and its version are therefore named in the reference text itself (`cutover_minimum/v1:`), and the `cutoverDigest` after it covers the gate name, the gate version, the ledger digest and the whole `cutoverMinimum` section (the waiver, `accepted`, `notProved` and the source evidence). A strict record is a bare digest, so the two cannot be confused. There is no separate column for the gate, the version, the approver or the time of the owner GO: those must be read from the reference and from the dated evidence of the recording operation.

### One measuring operation (`runCutoverMinimum`)

[`scripts/film-person-cutover-run.mjs`](https://github.com/vladimino/iptv-watchlist/blob/0273c7edc73f4adcb01ade2576c5f1c4024234e2/scripts/film-person-cutover-run.mjs), tested by `tests/film-person-cutover-run.mjs`; the guards of both files are mutation-checked by `tests/film-person-cutover-record-mutation.mjs` (15 recorder mutants and 52 run mutants, every one killed; a mutant that does not parse or load fails the check). **Inactive:** not bundled, no Worker or `src/` import, no CLI, nothing calls it. It is the narrow capture followed by the stage A stable cut, in one call, with **exactly one D1 write: the projector lease row of the cut**, released in a `finally`. It records nothing.

`source.verified` is not an argument. It is computed at the end of the run, in two parts:

1. **The run's own evidence (`deriveEvidence`).** Every item is a value the run observed, and any failure refuses the run **with no ledger at all**:
   - the allowlisted manifest: `verifyManifest` and `verifyDerived` are empty (current allowlist digest, every body and every D1-routed payload at its sha256);
   - a complete probe: exactly one manifest entry per allowlisted key the routes require, at its resolved key, present with ETag and sha256 or absent only when optional, and nothing else; every key `HEAD`ed again after the D1 cut; the cut read every class to the end;
   - R2 ETags unchanged: the list observed after the D1 cut equals the captured list key by key;
   - a stable D1 identity: schema, marker (mode, cutover, generation), fence, baseline, Discovery, published EPG and owner-review authority equal at four reads (capture start, capture end, before the cut, after the cut);
   - the witness equal at the same four points;
   - continuity of fence and lease: the fence row ok at all four reads, no foreign projector lease, window or Discovery lease live at any of them, and the run's own lease held from the first read of the cut to the last, with a consistent cut;
   - the manual owner-review facts (a count and a digest, never the link values) equal before the capture and after the cut.
2. **Transport provenance.** The R2 client and the D1 binding must be the objects `openProductionSource(env)` built for the production endpoints (`https://<account>.r2.cloudflarestorage.com`, bucket `iptv`, no endpoint override; the Cloudflare D1 API, database `iptv`, no endpoint override), and the D1 API must then describe the database as `iptv` with the configured id. That function takes no `fetch`, endpoint or flag argument, and the registry it writes is private to the module.

**What distinguishes a real run from a synthetic one is part 2 and only part 2.** A synthetic run can satisfy every check of part 1 against the sqlite stand-in and a loopback S3 server, so part 1 alone is never enough: such a run ends `verified:false` with `source_transport_not_production:r2` / `:d1`, its ledger fails both gates with `source_unverified`, and no path records it. The test asserts exactly that, with the transports as the only reasons.

**The honest limit.** This is provenance by construction inside one process, not a proof. Offline code has no root of trust and a ledger is a plain object: this prevents an accidental `verified:true` (a fixture, a rehearsal, an incomplete or ambiguous run); it does not authenticate a ledger that someone edits by hand, and it does not stop a process that replaces the global `fetch` before opening the source. The path through the real transports has never been executed: `openProductionSource` is covered only for what it registers and for the describe check against a stubbed `fetch`. An interrupted run is not resumed; a new attempt is a new run with a new manifest.

### The production chain (plan, not executed, authorizes nothing)

Each step is a separate, operation-specific owner GO with its own dated evidence. A step does not imply the next.

1. **One measuring operation.** `openProductionSource` with the read-only `R2_SNAPSHOT_*` set and the `D1_BACKFILL_*` set (the lease row needs a D1 write credential), loaded as the [`iptv-credentials` skill](../../.claude/skills/iptv-credentials/SKILL.md) describes, then `runCutoverMinimum`: the narrow capture and the stage A parity cut. The only write is the lease row. The bans and STOP conditions of the Stage B GO plan above apply unchanged.
2. **STOP on any refusal or unexplained difference.** A refused run, `verified:false`, a failing gate or one unexplained difference ends the chain. Nothing is retried automatically, no exception is invented, and the owner decides (an owner exception in the existing shape, a repair by the projector, or another measurement). A report is published only as sanitized evidence: counts and digests, no id, title, name or payload.
3. **Recording the baseline.** Only with a separate owner GO that names the path: `recordBaselineVerified` with the passing ledger, the generation the ledger was measured at and, for this gate, `path: RECORDING_PATHS.cutover_minimum`. A ledger digest names one measurement; a later write makes it stale, so the recording follows the measurement with the writers quiet.
4. **`r2` to `prepared`.** Only with another separate owner GO, by `transitionAuthority` against the verified baseline. Recording the baseline does not authorize it.

## Connector path (offline code, nothing executed)

**Status, 11 Nov 2026 (UTC): executed.** The heading describes the code as merged; the path has since run once in production. The measuring run (10:17 to 10:44 UTC), the baseline record (`verified`, reference `cutover_accepted/v2:<acceptedDigest>`) and the `r2` to `prepared` move (marker `prepared` / `open` / generation 1) are recorded in [the evidence](../evidence/d1-migration/air-373-baseline-prepared-2026-11-11.md) with their operator caveats. The marker is now `prepared`; the projector is still the only writer and R2 the authority. Moving on to `open` is a separate owner decision.

**Authority.** Owner decisions of 10 Nov 2026 for [AIR-373](https://trello.com/c/ugu3sQmp), recorded in [ADR 0110](../adr/0110-film-person-operator-copy-and-accepted-discrepancies.md), now **Accepted** following the successful [independent review](https://github.com/vladimino/iptv-watchlist/pull/501#pullrequestreview-5850223602):

1. *"ignore the discrepancies and prepare the migration"*: unexplained differences of the measured kind do not block recording the baseline and `r2` to `prepared`.
2. *"no token is needed, use the same path as before the pause"*: the path of [the measurement of 10 Nov 2026](../evidence/d1-migration/air-373-measured-parity-2026-11-10.md) is the path to use. The operator copies D1 through the Cloudflare API connector and the run is local.
3. *"exact measured numbers"* ([owner decision on PR #501](https://github.com/vladimino/iptv-watchlist/pull/501#issuecomment-6780196358)): the caps are exactly the counts measured on 10 Nov 2026, with no headroom.

**ADR 0110 has passed its owner-controlled acceptance gate.** The [owner decision](https://github.com/vladimino/iptv-watchlist/pull/501#issuecomment-6780196358) and [independent re-review](https://github.com/vladimino/iptv-watchlist/pull/501#pullrequestreview-5850223602) confirm exact measured caps and the complete missing-evidence guard. This removes only the procedural ADR-status block. **It is not a production operation GO**: the measuring run, baseline recording and marker transition each remain separate owner-controlled actions. The code does not read ADR status.

**Nothing in this section was executed against production, and the section authorizes nothing.** The measuring run with the production lease, the baseline record and `r2` to `prepared` are three separate owner GOs.

### What is built

- [`scripts/film-person-connector-run.mjs`](https://github.com/vladimino/iptv-watchlist/blob/0273c7edc73f4adcb01ade2576c5f1c4024234e2/scripts/film-person-connector-run.mjs): the connector path as a reviewed tool, with a small CLI (`plan`, `load`, `verify`, `run`, `seal`, `sql`). **Inactive:** not bundled, no Worker or `src/` import. It never calls the connector (only the human-facing operator session can) and its only network is the read-only R2 client it is given (`R2_SNAPSHOT_*`). The D1 side is the local copy: one read-only `SELECT` at a time, plus the three projector-lease statements applied to the copy. Private files (the copy, the measurement, the ledger) must be outside the repository; the CLI refuses a path inside it.
- [`src/film-person-cutover-accepted.js`](https://github.com/vladimino/iptv-watchlist/blob/0273c7edc73f4adcb01ade2576c5f1c4024234e2/src/film-person-cutover-accepted.js): the `cutover_accepted` version 1 gate and the two pinned permissions. **Inactive:** only the recorder names it, through a dynamic import inside its own path.
- Tests: `tests/film-person-cutover-accepted.mjs`, `tests/film-person-connector.mjs` and the mutation check `tests/film-person-connector-mutation.mjs` (68 gate mutants, 7 recorder mutants and 48 connector mutants, every one killed; a mutant that does not parse or load fails the check).

### The `cutover_accepted` gate

It is `cutover_minimum` version 1 with two differences. The gate calls the v1 gate and drops only its zero-unexplained reasons; the waiver of the owner-link values, the D1 identity, the witness, the fence, the lease and the probe rules apply unchanged. The strict gate and v1 are not modified and still refuse such a ledger.

**Accepted discrepancies (`ACCEPTED_DISCREPANCIES` v2, decisions 1 and 3, amended 11 Nov 2026).** Unexplained missing or extra rows are accepted up to a cap per class, and the cap is exactly the count measured on 11 Nov 2026 (`caps` equals `measured` in the constant). Version 1 (10 Nov 2026: person 6, personAlias 147, total 1,600) is superseded: a ledger that carries it fails `acceptance_not_permitted`, and `cutover_accepted` is now gate version 2, so the recorder path is `{gate: 'cutover_accepted', version: 2}`. The owner decision of 11 Nov 2026 ("ignore these 5") accepts that measurement: personAlias +8 over v1 (155), person -3 (3, the measured value, so the cap is lowered, not kept at 6), total +5 (1,605). The measurement is [dated evidence](../evidence/d1-migration/air-373-measured-parity-2026-11-11.md); that run itself is not a pass. There is no headroom: one unexplained row more in any class fails, and passing it needs a fresh owner approval and a new version of the constant.

| Class | Cap = measured (v2) | Class | Cap = measured (v2) |
| --- | ---: | --- | ---: |
| film | 8 | personLocalization | 3 |
| person | 3 | watchlist | 4 |
| filmExternalId | 16 | redirect | 4 |
| personExternalId | 3 | retirement | 4 |
| filmAlias | 145 | ratedAdmission | 708 |
| personAlias | 155 | retention | 401 |
| credit | 132 | projectionKey | 11 |
| filmLocalization | 8 | **total** | **1,605** |

A value that **differs** is never accepted: `differs` must be 0 in every class, explained or not. A class above its cap (`over_cap:<class>`), a differing value (`differs:<class>`), a class the constant does not list (`class_not_listed:<class>`) or a candidate acceptance that is not deeply equal to the constant (`acceptance_not_permitted`) fails. The acceptance, the per-class counts and the caps are in the ledger under `acceptedDigest`, and the gate result shows them (`accepted`, `notProved`, `discrepancies`).

**The operator-copy source (`OPERATOR_COPY_PERMISSION` v1, decision 2).** For a source of kind `operator-copy`, `source.verified` is not an argument. `buildCutoverAcceptedLedger` derives it from the facts of the evidence files, and the gate derives it again from the facts the ledger carries. It is `true` only when all of this holds:

- the statement set is complete: all 20 witness statements, all 10 gate statements and one row count for each of the 39 tables of the copy plan are present at T0, T1, T2 and in the copy comparison at T1. The set is `requiredStatementIds()`, derived from the same `COPY_TABLES` constant the plan copies from, not from the keys of the evidence. A missing one is `check_missing:<id>` or `copy_missing:<id>`; a statement outside the set is refused (`check_unknown:<id>`), not ignored;
- production gave the same rows at T0, T1 and T2 for every witness, gate and table-count statement, except the Discovery statements (`gate:discovery`, `gate:discoveryLease` and the counts of the five Discovery tables);
- the local copy gave the same rows as production at T1 for every one of those statements;
- the resync request read the Discovery generation first and last with the same value, that generation is the one the run saw, and every Discovery table of the copy equals production on its aggregate;
- the production projector lease was held by this run's lease id and live at T0, T1 and T2 (the lease row of each read), with the same `started_at`, and a later read shows it released;
- the manifest digest and the R2 ETags after the cut are the ones the run observed and are unchanged; the probe is complete; the read is consistent.

Missing or inconsistent evidence gives `verified:false` with its reasons, and both this gate and the recorder refuse the ledger. **This is operator attestation, not cryptographic proof.** The evidence files are plain JSON the operator saved from the connector, and the synthetic test builds such files with a fake connector. The checks stop an incomplete, mixed or moved run from being recorded; they do not authenticate one.

**Recording.** `recordBaselineVerified` takes `path: RECORDING_PATHS.cutover_accepted` (`{gate: 'cutover_accepted', version: 2}`) and stores `cutover_accepted/v2:<acceptedDigest>`. There is no fallback: the strict and v1 paths refuse this ledger and this path refuses a ledger without the section.

**The derived inputs are evidence, not scratch space.** `run` verifies the D1-derived values from a pristine deep copy taken right after the capture (`run.derivedProblems`), hands `runParity` its own deep copy and the tool's class-entry read a second one, and notes in the measurement whether `runParity`'s view build changed the values it was handed (`run.derivedInputsMutatedByView`; it never affects `verified`). Reason, observed on 11 Nov 2026 on production-shaped data (offline, see [the evidence](../evidence/d1-migration/air-373-derived-inputs-pristine-offline-2026-11-11.md)): the reviewed view build (`buildExpected`, called inside `runParity`) adds fields to the published EPG snapshot **in place** (owner-reviewed localized titles on programme and watchlist entries), so `verifyDerived` was `[]` right after the capture and `derived_digest:publishedEpg` afterwards. Verifying after `runParity` therefore refused every real run, and the second view build ran on already changed data.

### The tables that are copied

`COPY_TABLES` (39 tables) is every table a statement of the run names: the witness and gate statements, the D1 readers of the capture with all three routes in D1, the stage A cut with its AIR-286 check, the owner-review facts and the diagnostics of `runParity`. A view counts as its tables. The test runs that code against the stand-in with a tracing driver and asserts that the traced set equals the list; the five prediction fact tables are read only for a changed Film with a retained duplicate, so the test adds that one reviewed statement by its text.

`load` creates **every** table of the production DDL (tables, indexes and views, no triggers), because the readers check that the published EPG and Discovery tables exist. A table whose copy is not complete is never read as empty: the binding of the copy refuses any `SELECT` that names it (`connector_table_not_copied`), and the run stops.

### Operator procedure

Before step 1: an owner GO for the measuring run that names the production projector lease, the current authority markers and flags read live, and `node scripts/film-person-connector-run.mjs plan --out <private dir>`. `plan` writes `plan.json` and one `fn-*.js` per connector function. Every statement in them is generated from the reviewed code: the witness SQL from `readWitness`, the gate SQL from `GATE_STATEMENTS`, the lease SQL from `readStableCut`. Each function goes to the connector's `execute` tool as it is, and each result is saved to a file as returned. The results carry the plan digest; a file of another plan is refused.

| Step | Operator (connector) | Local |
| --- | --- | --- |
| 1. Lease | `fn-leaseAcquire.js`. **STOP** unless the returned row names this run's lease id: another holder is live | |
| 2. T0 | `fn-check.js` with `LABEL="T0"`: 20 witness, 10 gate and 39 count statements in one request | |
| 3. DDL | `fn-ddl.js` | `load` the result into a new copy file |
| 4. Copy | `fn-copy.js`, repeated with the `CURSOR` each `load` prints, until it is `null`. Pages by `rowid`; the page size is **per table** (`PAGE_ROWS`, 2,000, at the start of every table; it halves inside a table whose pages are large, and the cursor `{i,after,limit}` carries that table's own size to resume it); one result stays under about 8 MB, and a call stops after the current page once about 40 s of wall time have passed (`WALL_CLOCK_MS`; the connector's `execute` tool times out after 60 s), returning the chunks so far with a cursor that is not `null` | `load` each result, in order |
| 5. T1 | `fn-check.js` with `LABEL="T1"` | `verify` the copy against T1. **STOP** if any statement outside the Discovery ones differs |
| 6. Resync | `fn-resync.js` with `SINCE` set to the Discovery generation of T0 | `load` the result. **STOP** if it is not `equal`; if `discovery_generation_moved`, send the request again |
| 7. Run | | `run` with `R2_SNAPSHOT_*` loaded: the merged `captureProjectorInputs` and `runParity`, unmodified, then the class entries for the ledger. Writes `measurement.private.json` |
| 8. T2 | `fn-check.js` with `LABEL="T2"` | |
| 9. Release | `fn-leaseRelease.js`. The returned row must show no holder | |
| 10. Seal | | `seal` with the T0, T1, T2, resync and release files. Writes `ledger.private.json` (every key of every difference) and `report.json` (counts and digests only) |

**Saving a small result: the `pad` wrapper.** The connector returns a result below its inline threshold in the reply and does not save it to a file (the threshold itself was not measured). The operator may wrap any function of the plan so that the result is large enough to be saved:

```
const f = <the function text of fn-*.js, unchanged>;
const r = await f();
return {...r, pad: 'x'.repeat(200000)};
```

The function text inside is the generated text, character for character; only the wrapper around it is the operator's. `pad` is the one top-level field the tool ignores: `load`, `verify` and `seal` drop it when they read a result (`parseResult`), and a padded result loads, verifies and seals identically to a plain one (`tests/film-person-connector.mjs`). The generated functions never add padding themselves, and no other extra field is tolerated by name.

`fn-leaseRenew.js` extends the lease while the copy runs; the lease lasts 45 minutes from its last renewal and the hourly projector skips its tick while it is held. If the session is lost the lease expires on its own.

Then, each with its own owner GO and its own dated evidence:

11. **Baseline record** (requires separate owner GO after a valid, current measurement and passing gate). `sql` with the sealed ledger, the marker generation and a time writes `sql-baseline-record.json`: the exact batch `recordBaselineVerified` would send (obtained by running it against a recording binding over the copy), its two fence assertions, the three read-back `SELECT`s and the rows they must return. The operator sends the `sql` text as **one** request and then the read-back. `sql` emits nothing for a ledger that fails the gate.
12. **`r2` to `prepared`.** `sql-r2-to-prepared.json`, the batch of `transitionAuthority`, sent the same way after step 11 is read back. The trigger of migration `0013` refuses it without a verified baseline.

**Operational facts observed on 11 Nov 2026** (a real operator run through the Cloudflare API connector; observations, not guarantees):

- Each `fn-copy.js` call returns up to the result budget (about 8 MB). The 39-table copy took about 25 calls, and `published_epg_document` alone (about 60 KB a row) about 5 of them. Before the AIR-373 fix of 11 Nov 2026 the page size travelled in the cursor across tables, so after that table every later table was read in pages of 31 or 62 rows, the calls timed out at 60 s (3 times in that run) and the operator edited `CURSOR.limit` by hand; the page size is now per table and the call has the wall-clock guard above. The effect of the fix on a real run is not observed.
- **A quiet window is necessary.** The run needs the R2 ETags unchanged and the D1 witnesses equal at T0, T1 and T2. The Discovery Workflow and the hourly Predictions Task (which rewrote `enrichment/view-index.json` and rewrites the prediction state for about 25 minutes of each hour; the raw view index is retired and no longer written, [ADR 0192](../adr/0192-retire-view-index-selector-and-raw-object.md)) both write. Before step 1 check that Discovery is `complete` with a standing generation, that no prediction run is running (the latest `prediction_run` status, and the `prediction_lease` runner expiry), and that nothing else holds the projector lease. A run that straddles a write fails at T2 or at the ETag check and is a new run.
- **The projector lease can only be written through the `d1_database_query` tool of the Developer Platform connector.** The Cloudflare API connector's `execute` has no D1 write permission (error 7500), so `fn-leaseAcquire.js`, `fn-leaseRenew.js` and `fn-leaseRelease.js` cannot be run there; the same three statements go through `d1_database_query`. The generated reads (`fn-check.js`, `fn-ddl.js`, `fn-copy.js`, `fn-resync.js`) run through `execute`.
- Not proved: that these timings hold on another day, that 40 s leaves enough margin for every page the connector may return, that the `execute` result-size limit equals the 8 MB budget, or that the lease statements behave through `d1_database_query` exactly as the HTTP API of the plan assumes. The Developer Platform connector is deprecated.

**STOP conditions, no blind retry.** Any refusal of `load`, `verify`, `run` or `seal`; `verified:false`; a failing gate; a lease row that names another holder; a write whose outcome is unclear. After an unclear write, read the three read-back statements first; never send a batch twice. A stopped run is a new run with a new copy file, except the resync request, which may be sent again. `run` refuses with `capture:discovery_lease_live` when the resync caught the Discovery Workflow in the middle of a chunk: send the resync again after that lease has expired, then `run`. `run` itself changes nothing but the lease row of the copy, so it may be repeated on the same copy.

### What it proves and what it does not

It proves that, by the operator's evidence, production did not change on any witnessed aggregate between three reads while this run held the projector lease, that the copy answered every check as production did, and that the reviewed parity code found no differing value and no more unexplained rows in any class than were measured on 10 Nov 2026.

Not proved, and listed in every gate result:

- R2 and D1 are not one snapshot, and the D1 side is a copy taken minutes before the R2 reads. A writer that keeps every witness aggregate is not seen. Tables outside the witness are compared by row count and largest `rowid` only.
- The Discovery tables are compared by aggregates (row count, sums of generation and payload length, largest generation); a change that keeps them is not seen.
- The owner-link values are not compared.
- The accepted differences are not repaired. **`prepared` keeps the projector as the only writer and R2 as the authority**, so the empty `ratedAdmission`, `retention` and `retirement` tables change no behaviour at `prepared`. They are open gaps for the later `d1` activation ([AIR-374](https://trello.com/c/y3oT4gAK), the producer gaps of [AIR-371](https://trello.com/c/gt1afd0C)), which nothing here authorizes.
- _(Superseded 11 Nov 2026: the tool has since run against the real connector, see the status above; the connector response budget had to be lowered by hand from 8 MB to 4 MB.)_ Before that run the tool had never run against the real connector. The shape of an `execute` result and the atomicity of a multi-statement request sent through the connector are assumed from the D1 HTTP API (the former backfill executor's write unit), not observed.

