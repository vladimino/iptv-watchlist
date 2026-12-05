# ADR 0245: D1-native Predictions: one current prediction per `film.id`, evidence-based reconciliation of historical holders, computed bounded selection, canonical model input, and retirement of the queue document and R2 operational dependency

**Status:** Proposed  
**Original decision date:** not decided. The Product Owner approved the concept direction (C3 + C3a, P2, Q1, F1, R2, M2) on 2026-12-05; that is direction approval, not acceptance of this record.  
**Recorded at:** 2026-12-05, from `main` `f8ae1ad` (the actual-state trace was taken at `2c5a063`; no Predictions path changed between them)  
**Approval source:** not documented for this record (Proposed). Direction approval: [final owner concept direction and consolidated handoff, AIR-768, 5 December 2026](https://trello.com/c/rYrPyzwa#comment-6b144da55362a6ca89c343f5); [partial direction](https://trello.com/c/rYrPyzwa#comment-6b144b7648f1e4640320cfd3); [coordinator re-review v2](https://trello.com/c/rYrPyzwa#comment-6b140362ab87999ea41ebb8c)  
**Related work:** [AIR-768](https://trello.com/c/rYrPyzwa) (this record), [AIR-748](https://trello.com/c/awpxoPlJ) (held; OOM fix and implementation of selection, refresh, submit, recovery and diagnostics against this contract), [AIR-712](https://trello.com/c/pL31RhTn) (superseded architecture part; its evidence is kept), [AIR-775](https://trello.com/c/JrqUlFXd) (identity), [AIR-769](https://trello.com/c/z96Skw6c) (enrichment), [AIR-654](https://trello.com/c/ikRazN31) (rollback context [AIR-649](https://trello.com/c/AmxRHJOS)); input: [ADR 0237](0237-d1-native-target-architecture.md) (Accepted) and the [accepted AIR-749 audit](https://github.com/vladimino/iptv-watchlist/blob/02515ef014efc843f450354811a92cff2e63b372/docs/evidence/architecture/air-749-d1-native-architecture-audit-2026-12-04.md); trace: [AIR-768 actual-state trace](../evidence/prediction/air-768-actual-state-trace-2026-12-05.md)  
**Supersedes:** None as a whole. It proposes explicit amendments and supersessions in part (decision 13). None takes effect until this record is Accepted and the registry is updated.  
**Superseded by:** None

## Context

[ADR 0237](0237-d1-native-target-architecture.md) fixed the target: one logical current prediction per `film.id` (INV-6), facts related to `film.id` when written (INV-4), derived rather than stored selection (INV-8), every admitted Film in every applicable process (INV-9), and retirement as part of done (INV-13). Its decision 8 names the Predictions retirements; its decision 9 proposes the clause amendments. This record is the domain contract that makes them concrete. The accepted owner direction fixes the product rules (decision 6). Everything below that is current behavior is stated from the pinned trace, not from documentation.

**What the code does today** (`main` `2c5a063`, verified; line numbers are in the [trace](../evidence/prediction/air-768-actual-state-trace-2026-12-05.md)):

- **Ownership is by storage key, not `film.id`.** `prediction_pointer`, `prediction_fingerprint` and `prediction_lineage` are keyed by a legacy storage key (`tmdb_<n>` or a Letterboxd id) with no reference to `film.id` ([ADR 0078](0078-d1-authoritative-prediction-domain.md) decision 1). One Film can hold several spellings, and so several pointers. [ADR 0229](0229-ordinary-prediction-work-uses-the-proven-storage-key.md) defers every multi-holder or unproven Film. The pure observation code, `decidePredictionWorkKey`, `saveProven`, `buildPredictionCommitProof` and `readPredictionCoverage` exist but have no Worker or runner caller; only tests call them. The ordinary save path (`batchSubmit` to `saveMutable`) carries no ratings or Watchlist predicate.
- **The queue is one JSON document.** `prediction_queue` holds ordered chunks of one document rewritten whole (delete and reinsert) on every change under a generation compare-and-swap on the single global `prediction_domain_authority.generation`. Every read decodes it whole. Writers: the runner routes, the EPG commit tail, `epg_scan`, profile publication, the resolver checkpoint, `queue/reconcile`, and the hourly `reconcilePredictionOrdering`. Readers include the runner, settle, `queueStatus`, the MCP queue tools, monitor, admin health, recovery views and `src/admin/limbo.js`, which reads the R2 mirror directly. The held-stage start that [AIR-748](https://trello.com/c/awpxoPlJ) investigated decoded this document sixteen times for seven held rows.
- **Only a small part of the document is control state.** Per-film retry records (budget 10, [ADR 0152](0152-prediction-retry-attempt-budget.md)), the recovery revision, the carried priority origin and cumulative counters cannot be recomputed. Lanes, `priority`, `work`, counts, signatures and `lastBatch` are derived by `buildPredictionQueue` from the catalog, programme, view index, profile and fingerprints.
- **Eligible population.** Watchlist plus every discovered-catalog Film, minus documentary and concert policy exclusions ([ADR 0154](0154-prediction-eligibility-independent-of-epg.md)), minus lid-only Films without a trusted TMDB claim ([ADR 0217](0217-source-independent-film-admission.md) decision 9, M1), minus Films with a current prediction, minus retry-exhausted Films. No rule tests rated or watched. A Film admitted only through the rated archive or Diary and absent from the catalog and Watchlist is never queued.
- **Selection.** `queueLaneIds` takes the hot lane when it is non-empty and the cold lane only when hot is empty; `queueReadyIds` applies the `retryAt` backoff filter afterwards. When every hot Film is in backoff the ready set is empty and cold ready work is not taken. Recovery slots (ADR 0197) are a hard cap; migration (ADR 0035 section 6) is a ceiling that can leave slots empty.
- **Model input** comes from `programme.json`, the Discovery admission payload or `watchlist.json`; no canonical `film_metadata`, `film_metadata_field` or credit row is read. The batch `inputHash` includes the model metadata, so a held or staged row drops as `stale_input`. The committed fingerprint hash covers only the model output content; fingerprint reuse depends on genres only, and prediction freshness on profile, fingerprint and prompt versions. A canonical metadata change therefore reaches neither the next model input nor the work selection until an EPG publication.
- **Bodies.** Prediction version, fingerprint, profile and assessment bodies are immutable R2 objects keyed by the storage id. `savePredictions` verifies every current and history R2 body before the D1 batch, and the current fingerprint read overlays the R2 body (ADR 0078 decision 4). R2 is therefore a runtime dependency today, not only an archive. `display_json` already stores the prediction record minus pointer fields, so the same content is held twice.

## Decision

This record proposes one Predictions domain contract. The current and target diagrams are in the [prediction pipeline page](../architecture/prediction-pipeline.md#proposed-d1-native-target-adr-0245-proposed-not-delivered). It is a design. Nothing here is delivered, deployed, applied or activated, and it grants no production operation (see Recovery and migration boundary).

### 1. Ownership and typed states

1. **One current prediction per `film.id`.** A Film has at most one current prediction version and at most one current fingerprint version. Both are written against `film.id` and only against it. A key that arrives as a Letterboxd id, `tmdb_<n>` or a historical storage key is resolved to `film.id` by the admission path (AIR-775) before it reaches this domain; Predictions never creates a Film and never accepts an unresolved or conflicting identity (`unresolved` and `conflict` external-id states never produce a prediction row).
2. **Typed read state.** A reader reports, per Film: `present` (a current version), `stale` (a current version whose compatibility or material-input verdict says refresh), `absent` (a complete indexed empty result in this domain), `conflict` (reconciliation could not choose a current, decision 9) or `unknown` (the owning read could not be completed). A missing rating, a missing EPG show, a missing Watchlist membership and an unavailable Personal domain never change the state (INV-5, INV-6).
3. **Historical holders are evidence, not input.** The legacy storage keys, aliases and old pointer rows are consulted only by the reconciliation (decision 9) and by diagnostics of it. After cutover no ordinary planner, runner, reader or writer reads them.

### 2. Logical model

Table and column names are fixed by the schema card (S1). The contract is the entities, keys, relationships and access patterns.

| Entity | Identity and key | Content and ownership | Mutability |
| --- | --- | --- | --- |
| Prediction version | `(film_id, version_id)`; `version_id` is the canonical content hash | Model fields (`predictedRating`, `probability4Plus`, `confidence`, `matchSignals`, `mainRisk`, `moodLabels`), Worker-generated fields, profile version and hash, fingerprint hash, schema and prompt versions, run id, `confidenceAssessment`, one input basis (decision 7), one canonical JSON payload and its SHA-256. Owned by the prediction writer | Immutable once written. A different body under the same key is an error |
| Fingerprint version | `(film_id, fingerprint_hash)` | Fingerprint content (at most 12,000 characters by the existing validator), schema and prompt versions, `produced`, `fields`, evidence map, generation provenance. Owned by the prediction writer | Immutable body; `invalidated_at` is the one legitimate attribute mutation, recorded not overwritten |
| Current pointer | `film_id` | References the current prediction version and the current fingerprint version, with a state (`present` or `conflict`) and the reconciliation reason when relevant. One row per Film | Updated only in a guarded batch that also records the replaced version as lineage |
| Lineage | `(film_id, version_id)` ordered by `replaced_at` | A version that is no longer current, with the reason (`superseded`, `reconciled_equivalent`, `reconciled_dominated`, `conflict_evidence`). History is bounded by the existing retention semantics (at most 80 rows per Film today); the bound is a contract value, not a storage limit on evidence | Append only |
| Profile version | `version` (unique active) | Profile body, hash, lineage. Bounded atomic write rules in decision 11 | Immutable per version |
| Assessment | child of one prediction version | The optional caller-reported assessment (at most 3,000 bytes, [ADR 0132](0132-prediction-assessment-artifact.md)); never read by any freshness or eligibility rule | Immutable |
| Input basis | child of one version, role `generated_with` or `observed_baseline` | The source value digests and versions of the material fields (decision 7) | Immutable |
| Retry or hold | `film_id` | `attempts`, `retryAt`, `failedAt`, `kind`, `lastRunId`, validation summary (ADR 0152). Owned by the settle path | Mutable control state |
| Runner and writer lease, run, manifest, source, stage, outbox, recovery revision and intents | existing D1 families | Unchanged contract (ADR 0188, 0194, 0195, 0165) except that their film keys become `film.id` | Existing |
| Reconciliation record | `(film_id, historical_key, version_ref)` | One row per historical holder version: how it was classified and why. Evidence for parity and for later Film merges | Append only |

No document is stored for selection. There is no stored lane, `pending` list, `work` map, count, signature or `lastBatch` used as a selection input.

### 3. Access patterns and bounds (INV-14)

- **Read by Film:** one indexed read of the current pointer (and the version payload when the payload is needed), by `film.id`. A list of N Films is one keyed read of N pointers, not a collection read.
- **Selection:** at batch start, per category in the order of decision 6, an indexed keyset page of candidates whose cheap predicates (identity proven, not excluded by policy, no current pointer or stale by the version columns, not in backoff, not exhausted, not staged) are evaluated in SQL. Only the page is then evaluated in code for the compatibility verdict ([ADR 0035](0035-selective-fingerprint-transition-compatibility.md)) and the material-input comparison. The number of candidate evaluations per start is bounded by the existing `BATCH_SCAN_LIMIT` (300, of which at most 100 are recovery probes) and the statement count per start by a ceiling the selection card fixes with a test (starting target: at most 80 statements, as in [ADR 0216](0216-canonical-film-lifecycle-and-unified-read-contract.md) amendment of AIR-651). No path decodes a whole collection.
- **Writes:** one guarded D1 batch per committed Film: lease, epoch, gate and generation guards, the new version rows, the pointer move, the lineage row, the staged-row delete when draining. The per-statement limits (100 bound parameters, 100 KB statement) bound the payload in one batch; a payload that does not fit is a typed refusal, never a truncation.
- **Counts and diagnostics** (pending, hot, cold, coverage, age of waiting work by category, throughput) are computed on demand by indexed aggregate queries with bounded cost; none is persisted as a queue snapshot.

### 4. Eligibility

Every admitted Film is eligible for a prediction and for its refresh (INV-9). Membership, source and availability set priority (decision 6) and never eligibility.

| Case | Contract |
| --- | --- |
| Unresolved or conflicting admission | Not a Film, not eligible. Nothing is written. AIR-775 owns the typed state |
| Documentary and concert (ADR 0154 policy) | Excluded. The policy fence stays |
| Rated-only, retained, Diary-only or history-only Film, not in the catalog or Watchlist | Eligible as soon as it is an admitted Film and its model input is available. This closes the audit gap |
| Admitted Film with a proven-absent TMDB id (lid-only, ADR 0217) | The current exclusion is **temporary**. It stays in force until a separately gated activation, and this record activates nothing. The required inputs for the exit are fixed here so the exit is not an open-ended exception: a trusted identity claim (a verified Letterboxd claim), model input available from canonical metadata (year is optional for a lid-only Film), and the typed state `proven_absent` for TMDB under [ADR 0241](0241-one-film-admission-commits-verified-identity-typed-external-id-state-and-evidence.md), which is modeled there but has no enabled proof rule today, so the exit stays closed until its own owner-approved card enables one. When these hold and the gate is opened by its own owner-approved card, the Film is an ordinary Film for this domain |
| Retry exhausted | [ADR 0152](0152-prediction-retry-attempt-budget.md) is preserved unchanged: ten saved retryable attempts exclude the Film from automatic selection, a rebuild or an EPG generation never resets it, and owner recovery stays the only lift ([ADR 0165](0165-scoped-prediction-recovery-intent.md)). Only the key changes to `film.id`. ADR 0237 decision 6 says exhaustion "must clear on refresh"; the sentence is clarified, not applied literally (decision 13) |
| Model input unavailable (canonical metadata not yet complete enough for the contract) | Not ready: skipped without a retry attempt and without failing the run; it becomes ready when the metadata is. A missing upstream fact is not fabricated |

### 5. Canonical model input

The model input is read by `film.id` from canonical Film metadata and credits (`film_metadata`, `film_metadata_field`, `film_person_credit`, effective localization), through the canonical reader, with no read of `programme.json`, the admission payload or `watchlist.json` for model metadata. EPG supplies availability and priority only (INV-7). The adapter produces the existing `modelMetadata` shape (`title`, `original`, `year`, `genres`, `synopsis`, `directors`, `actors`, `runtime`, source URIs) and states per field which canonical source supplies it and what a missing field means; coverage of every field is proved by the adapter card before any cutover.

### 6. Selection policy (owner decisions P2, Q1, F1, R2, M2)

**Ready candidate.** A Film is a ready candidate when it is eligible (decision 4), its identity is proven, its model input is available, it is not exhausted, not in backoff (`retryAt` in the future), not staged, and it needs work: no current prediction (missing) or a stale one (refresh, including fingerprint migration). Readiness is evaluated before ordering, so a higher-priority Film that is not ready never blocks a ready lower-priority Film (Q1).

**Categories (P2), strict order, no Film in two categories (first match wins):**

1. **Hot.** A show in the existing hot window (start in `[now - 72h, now + 24h)`, with the accepted Hot and Last Chance urgency, `rank` 0 and 1) from the last authoritative Availability publication. The accepted semantics of ADR 0154 are kept: availability priority comes from a completed publication, and the last-known priority of the last completed publication is honored for 36 hours. It is read from the published availability facts by `film.id`, not from a stored per-Film carried copy.
2. **Watchlist.** A current Watchlist member (indexed membership by `film.id`) that is not Hot.
3. **Unwatched.** Not Hot, not a member, and not proven watched.
4. **Watched.** Not Hot, not a member, and proven watched.

**Order inside a category.** Inside Hot the accepted urgency order is unchanged (rank, then remaining availability time, then available now or today). Then (F1) Films without a prediction before refresh of an existing one (a fingerprint migration is a refresh), then a deterministic tie-break (earliest availability, then `discoveredAt` descending, then `film.id`). F1 does not move missing work ahead of a higher category.

**Watched semantics and the degraded ranking.** The categories use evidence, never inference. `Watched` needs a proven watched fact by `film.id` from the Personal domain (a stored row). `Unwatched` is the complement of proven watched among Films whose Personal read completed; a Film whose Personal read is `unknown` is **not** treated as proven unwatched. The Personal domain is not an eligibility or freshness dependency, and Ratings coverage is not restored as a dependency (ADR 0216 decision 6b retires). When the watched state of a Film is `unknown`, the ranking places it in category 3 after the Films known to be unwatched and before proven watched. If the Personal read is entirely unavailable, every non-Hot non-member Film is `unknown`, category 3 is ordered by the deterministic tie-break, and no work is lost or delayed beyond that order. This placement of `unknown` is a product choice made explicit here for the owner's review at the ADR decision; the alternative is to treat `unknown` as unwatched or as watched.

**Strict priority and observation (Q1).** Ready candidates are taken in this order, with no mandatory Cold share, no aging or priority promotion and no category quota. Backlog is observed, not compensated: diagnostics expose, per category, the number waiting, the age of the oldest waiting ready work, the arrival of new work and the throughput of the runs. If starvation actually appears, it is a separate owner discussion; this record does not assume sustained overload. Q1 does not cancel the recovery reservation below.

**Composition of one manifest (R2, M2).** For a manifest of N slots, in this order and with this precedence:

1. **Recovery first, protected share.** Up to `R = N >= 2 ? max(1, floor(0.4 * N)) : 0` slots go to owner-confirmed recovery candidates, ordered as ADR 0197 decision 3 (cohort confirmation time, queue position replaced by the ordinary order, `film.id`), under unchanged cohort, TTL, intent-version and eligibility rules. Unused recovery slots return to ordinary work. The share is not raised at the expense of ready ordinary work.
2. **Ordinary fill with a migration share.** The remaining `S = N - taken` slots are filled from the ordinary ready candidates in the order above. While non-migration ready work competes, at most `ceil(0.5 * S)` of those slots go to fingerprint-migration Films (the ADR 0035 share, now applied to the remaining ordinary slots).
3. **Work-conserving fill.** If slots remain after the ordinary non-migration ready work is exhausted, ready migration Films fill them (M2), in order, beyond the share. If slots still remain and ordinary ready work is exhausted, remaining owner-confirmed recovery candidates fill them (R2), beyond the 40% share, in recovery order. No slot is left empty merely because of a cap.
4. A Film appears at most once in a manifest; a candidate taken in an earlier step is excluded from later ones.

| Case (N = 5 unless stated) | Result |
| --- | --- |
| Mixed: 3 recovery candidates, 10 ordinary ready of which 4 migration | `R = 2` recovery, `S = 3`, migration at most `ceil(1.5) = 2`; the third recovery candidate waits |
| Only recovery: 4 recovery candidates, no ordinary ready work | 2 protected, then 2 more by R2: 4 slots, 1 slot empty (nothing ready) |
| Only migration: 10 migration Films, nothing else | `S = 5`, share 3 applies only while competing; with no competitor all 5 slots are migration (M2) |
| Blocked: every Hot Film in backoff, one Cold Film ready | the Cold Film is taken (Q1); this is a regression test of `queueLaneIds` |
| `N = 1`, one ordinary ready and one recovery candidate | ordinary first (no protected recovery slot for `N = 1`); recovery only when no ordinary Film is ready |
| `N = 2` | `R = max(1, floor(0.8)) = 1` |
| Recovery candidate whose stored version moved on | not a recovery slot; ordinary rules (ADR 0197 decision 2 kept) |

Pinned calls (`pin`) are never reordered, as today. A dry run is the faithful preview of the real selection.

### 7. Freshness and material input

Two freshness levels are kept apart and neither is defined by lane, availability or display text.

1. **Batch-level input check (existing).** The batch `inputHash` and the origin `filmInputHash` of a held or staged row decide `stale_input` for work in flight. It is computed from the canonical model input of decision 5 and is unchanged in role.
2. **Freshness of a committed version.** A current prediction or fingerprint is stale when its compatibility verdict says so (profile hash and version, schema and prompt versions, registry; ADR 0035) **or** when its recorded input basis no longer matches the Film's current material input.

**Material fields.** The classification below is part of this contract; changing it needs an amendment. It is verified against field semantics, not labels.

| Field | Material? | Reason |
| --- | --- | --- |
| `genres`, `year`, `runtime`, `synopsis`, directors, actors (credits) | Yes | They are model input content; genres already decide fingerprint compatibility today |
| Original title | Yes | It identifies the work for research |
| Owner-tier change of any of the above | Yes | An owner decision is never display-only |
| Localized display title, poster, source URLs, search aliases | No | Presentation or navigation; they do not change what the model knows. A title correction that is an identity correction arrives as an original-title or identity change, which is material |
| Availability, shows, lanes, Watchlist membership, EPG publication | No | Priority, not input |

**Input basis.** A version records the value digests (`film_metadata_field.value_digest` for the field-level facts) and versions (the people or credits version) of the material fields it was generated with, as role `generated_with`. A material change is then detected by an indexed comparison of the stored basis with the Film's current field digests and versions, with no hashing in SQL and no catalog scan, and a Film whose basis differs becomes a refresh candidate (category and F1 rules unchanged). No version is invalidated by a display-only edit and no EPG publication touches the basis.

**Legacy baseline without falsifying provenance.** Existing versions have no basis. A one-time, separately gated baseline writes, for each current version, the **observed** current digests with role `observed_baseline`, `observed_at` the baseline time and no claim that the model saw that input. A version with only an observed baseline is not stale by that fact and is not regenerated by the baseline: there is no mass regeneration. From the baseline on, any later material change is detected against it, including for legacy versions, and a test proves it. The accepted limitation, stated for the owner: a material change that happened between a legacy generation and the baseline cannot be known and is not detected. Until the baseline runs, a legacy version has `basis_unknown`, which means "not yet comparable", neither fresh nor stale for this rule (the compatibility verdict of ADR 0035 still applies to it).

**Proof obligations.** A canonical metadata write with no EPG publication changes the next model input and selects the Film; a display-only write creates no work; an EPG publication changes priority and availability and no model input and no basis.

### 8. Submit, settle, recovery and late submit (preserved semantics)

The following are kept as contracts and re-expressed on `film.id`: the pinned manifest and its hash, parts and readiness edit; the transferable stage with its digest-fenced drop; `useHeld`; per-film isolation of a submit; idempotent replay (`(runId, filmId, inputDigest)`); the digest comparison of a replay after a crash window; the runner and writer lease, epoch, task label, invocation key and argument hash; the commit gate and guards; retry growth and backoff, `retryHeal` (a run's failure is saved on the run before it reaches the retry record); the previous-run recovery at start; the single terminal Event and the D1 outbox; scoped recovery intents ([ADR 0165](0165-scoped-prediction-recovery-intent.md)) keyed by `film.id` with the stored id kept as a source reference ([ADR 0201](0201-recovery-admits-stored-letterboxd-id-via-catalog-film.md) intent survives); and the late-submit behavior (a submit after a lost lease writes nothing, answers `lease_lost` or `gate_lost` and leaves only unreferenced bodies, none after this record because bodies are rows in the same guarded batch).

What changes: the film key; a settle removes nothing from a stored lane because no lane is stored (a successful commit moves the pointer, and the Film simply stops being a candidate); retry records are the only per-Film settle state; and the retry write and the version write may share one guarded batch where they belong to the same Film, which removes the separate `retryHeal` window for that case while keeping the heal for a failure that has no version.

### 9. Evidence-based reconciliation of historical holders (owner decisions C3, C3a)

**Attribution first.** Reconciliation acts only on a Film whose identity is proven by the canonical Film domain. A holder whose storage key does not resolve to exactly one proven `film.id` (unresolved, conflicting, retired without survivor, TV key, unrepresentable spelling) is not reconciled, not adopted and not regenerated: it is fenced and reported, and AIR-775 owns the identity. Attribution is separate from version difference: several holders of one proven Film are not by themselves a conflict.

**Version-level inventory.** Every historical version is accounted for: current pointers, lineage rows, fingerprint rows and every referenced body, with hash and key, under every holder spelling. Nothing is renamed, merged or deleted. Each version receives exactly one reconciliation record.

**Comparator.** Deterministic, explainable, offline, with no model or research call, written as a pure function over stored facts so that it can be reused for future Film merges. Steps, in order; the first step that decides, decides:

1. **Integrity and attribution.** The body hash verifies and the body belongs to the proven Film. A version that fails is excluded as unproven and kept as evidence. It cannot win.
2. **Comparability class.** `(fingerprintSchemaVersion, fingerprintPromptVersion, predictionPromptVersion, tasteProfileHash)`. A version in the class compatible with the current profile and contract (by the existing compatibility rules) is `compatible`; the rest are `stale`. Quality is compared only inside one class. Two versions of different classes are incomparable on quality. A fresh date never stands in for quality.
3. **Normalized equivalence.** Normalized content is the six model fields and the content fingerprint hash, with storage id, run id, timestamps and other provenance removed. Versions with identical normalized content are `equivalent`: one representative is chosen deterministically (the lowest canonical content hash), the others become lineage with reason `reconciled_equivalent`, nothing is regenerated. Versions that differ only in the text fields (`matchSignals`, `mainRisk`, `moodLabels`) and agree on `predictedRating`, `probability4Plus` and `confidence` are **outcome-equivalent**: they are treated as equivalent for currentness and the representative is chosen by step 4.
4. **Evidence quality by verified facts only.** The assessor `assessPredictionConfidence` is recomputed from the stored fingerprint (a pure function, no storage, no URL fetch); a stored `confidenceAssessment` is not trusted as an input. Quality is compared as **dominance** over the structurally supported counts (`mechanicsSupported`, `keySupported`, `genreSupported`) and the status and level of the assessment: version A dominates B when A is at least as good on every dimension and strictly better on at least one. `unknown` and `not_applicable` are gaps, not negative evidence, and are not counted against a version. A declared source (`model_knowledge`, a URL) is recorded as declared and is never counted as verified. A reference count, a text length, a recent date, `predictedRating` and the model's own `confidence` are never evidence. Where neither dominates, or either side is `legacy` or `insufficient` without a verified difference, the result is `incomparable`.
5. **Declared completeness (tie-break only).** When two versions are equal on every verified dimension and a caller-reported assessment exists for both, the assessment's declared research completeness may break the tie, recorded as `declared`, never as verified. The assessment content is not exposed by the comparator; only an enum result and reason codes are recorded (the private-context boundary of ADR 0132 stands). Using the assessment in reconciliation amends the diagnostic-only rule of ADR 0132 narrowly (decision 13).

**Outcomes.**

- **Chosen current.** One version is chosen by steps 1 to 5. The others become lineage with the reason and the explanation (the step, the dimensions and the counts compared). A chosen version that is `stale` stays stale: it becomes the current pointer with its stale verdict and enters ordinary refresh. A stale-only set never becomes fresh by being chosen.
- **Unresolvable (C3a).** If the versions differ materially (different outcome fields) and the comparator returns `incomparable` or the evidence base is incomplete, the versions are kept as lineage with reason `conflict_evidence`, the Film's pointer is marked `conflict` (current unknown, with the reason), and the Film becomes an ordinary missing-work candidate. Normal generation writes one new canonical current under `film.id` (never a third holder, because every write is by `film.id`). A success clears the `conflict` marker and records the resolution; a failure keeps the evidence and follows the ordinary retry, backoff and fence rules. The owner is not asked to choose a rating by default. No winner is invented under genuine ambiguity, and there is no mass regeneration.
- **Reporting.** Each decision stores the comparator version and an explanation that a reviewer can replay from the stored facts. The counts of each outcome are reported; the number of genuine conflicts is not estimated here, because the trace has no data for it (the AIR-712 census counted Films with several holders and different stored hashes, which is not proof of different content or currentness; the ADR 0216 sample of 15 keys is a different, earlier selection).

**Parity.** Parity is by version, not by holder: the count and the set of historical versions (by key and hash) equals the sum of chosen currents, lineage and unproven rows, with zero unaccounted versions. The reconciliation is repeatable and idempotent, runs first into shadow rows with the old authority serving, and its report is the cutover evidence (decision 16).

### 10. Persisted control state

Each state that is persisted is justified here. Everything else in the old queue document is derived and retires.

| State | Why computation is not enough | Owner | Consistency | Exit or review |
| --- | --- | --- | --- | --- |
| Retry or hold per Film | Failure history cannot be recomputed | Settle path | Same guarded batch as the version write for a Film; the failure save-then-heal sequence for a Film without a version | Kept (ADR 0152) |
| Runner and writer lease, epoch, task label, key and argument hashes, gate | Safety against double work | Runner | D1 compare-and-swap row | Kept |
| Run, manifest, source, stage, outbox | In-flight work and at-least-once Event delivery | Runner | Existing guarded batches | Kept |
| Recovery revision and intents | Owner decisions | Recovery | Existing triggers | Kept |
| Pointer state `conflict` and reason | An unresolved comparator outcome is not recomputable cheaply and must be fenced until success | Reconciliation and writer | Same batch as the pointer | Cleared on success |
| Input basis rows | Needed to detect a material change by an indexed join | Prediction writer | Same batch as the version | Kept |
| Metadata material version projection (only if the Film domain has no per-Film metadata version to reuse) | Per-field digests exist; a per-Film comparison needs a stable key | Canonical metadata writer (AIR-769) | Same batch as the metadata write | Reviewed when AIR-769 delivers; not created if reusable |
| Cumulative counters (`hotAddedTotal`, `hotProcessedTotal`) | Telemetry only | none | none | **Retired**; replaced by computed counts and per-run records |
| Carried priority per Film | Not needed: derived from the last authoritative Availability publication | none | none | **Retired** |

A deferred-start receipt (`enrichment/batch-start/` attempt and outcome) is control state of a protocol that no standing Task uses (ADR 0195 is the Tasks' protocol; ADR 0193 is retained reachable code). It is retired only after every user is checked against the live Scheduled Task registry and the code paths; if a user is found, it becomes an idempotent D1 control row, not an automatic port. The absence of a Task in an old document is not proof (decision 12).

### 11. R2 disposition

- **Default:** D1. Current and historical prediction versions, current and historical fingerprint versions, profile versions and assessments are rows with relational ownership. A bounded per-version JSON payload is allowed as the content of a row; it is not a document architecture.
- **Offline size evidence** (existing validators and measurements): fingerprint at most 12,000 characters; assessment at most 3,000 bytes; prediction record about 5 KB measured per submit item; at most 80 history rows per Film. These fit a D1 row and a guarded batch. **Profile versions have no cap in the validators the trace found**; the schema card measures the actual profile body against fixtures and either stores it in bounded chunked rows (the pattern the queue already uses) or, only if a concrete need is demonstrated, keeps a justified R2 object. No production size read is requested; the one decision a production size would change is the profile placement, and it is settled by the fixtures and the bound above.
- **Duplicates are eliminated.** `display_json` and the version body are one payload; the pointer and the display copy are not two stores.
- **Historical objects stay.** The existing immutable R2 version, fingerprint, profile and assessment objects remain as historical evidence under their keys, are not renamed and are not copied blindly. Each reconciliation record keeps the key and hash. They are read only by reconciliation, parity and replay tooling, never by ordinary runtime. Deleting them is a separately authorized retirement, not part of this record.
- **Mutable R2 mirrors** (`predictions.json`, `fingerprint.json`, the queue, lease and run mirrors) retire: their writes stop after the cutover and the readers named in decision 12 are removed first.

### 12. Retirement inventory and exit proof

| Retired path | Exit condition and proof |
| --- | --- |
| The `prediction_queue` document and its `dict1` encoding, `buildPredictionQueue`, `refreshPredictionQueue`, `currentPredictionQueue`, `mutatePredictionQueue`, `readQueueHead`, `settleQueueFilms`, `guardedSettle`, `queueAdvanceGate` | No runtime read or write; a reader and writer inventory with zero hits, then a bounded observation |
| Queue writers: runner settle, EPG commit tail, `epg_scan`, `profile_updated`, `resolver_checkpoint`, `manual_reconcile` (`queue/reconcile`), `reconcilePredictionOrdering` and its cron hook | Each writer removed; the EPG commit and the profile publication no longer touch Predictions state |
| `peReconcileQueue` | Not found by that name in `src`; recorded as verified absent, and the `queue/reconcile` route is the item retired |
| MCP and API queue tools: `prediction_queue_overview`, `prediction_film_diagnostics`, `prediction_pending`, `prediction_hot_parity`, `enrichment_queue`, `queueStatus` and the status footers | Replaced by computed diagnostics (backlog by category, age, throughput, per-Film verdict); `prediction_hot_parity` becomes a cutover parity check and is then removed |
| `src/admin/limbo.js` direct read of `enrichment/prediction-queue.json`; admin health and monitor queue reads | Readers moved to computed facts; zero reads of the mirror |
| Recovery overlay as a queue input | The recovery reservation reads intents by `film.id`; the overlay read for selection retires |
| `offline-importer` classes `derived_projection` (queue, view index) and the mutable prediction mirrors | Documented non-executable, then removed |
| Mutable R2 mirrors and their writes (`mirror()`) and the R2 fallbacks in `film-history-sources` | No ordinary reader; the writes stop; code removed |
| Dormant modules `saveProven`, `buildPredictionCommitProof`, `decidePredictionWorkKey`, `readPredictionCoverage`, the identity observation reader and observation code, `prediction_current` and `prediction_history` tables | Retired or reused by the reconciler where their pure logic applies; **PR [#1222](https://github.com/vladimino/iptv-watchlist/pull/1222) (S4a planner) disposition belongs to the Coordinator; this record neither merges nor closes it** |
| The R2 programme and admission model-metadata read (`readFilmsById` chain) | Model input reads canonical metadata only |
| Ratings coverage as a Predictions read condition (`predictionsSection` coupling, ADR 0216 decision 6b) | No reader consults coverage; the scenario "prediction without personal rating" passes |
| Deferred-start receipts and the ADR 0193 start | After the registry check described in decision 10 |
| Historical holder keys as an ordinary key | Reconciliation complete and parity proven; keys remain only as lineage |

### 13. Clause dispositions (proposed; effective only on Acceptance)

| Record and clause | Disposition |
| --- | --- |
| ADR 0015 (cold work runs only when no hot work remains) | **Amend:** strict category priority with work-conserving selection (decision 6); hot-first urgency is kept inside Hot and as the first category |
| ADR 0035 section 6 (priority order hot, watchlist, Finds, other cold; capped migration) | **Amend:** order replaced by P2; "missing before migration within a lane" retained as F1 within a category; the migration cap becomes the M2 share with work-conserving fill. Other sections retained |
| ADR 0078 decisions 1, 4, 5 | **Supersede in part:** key by `film.id`; D1 bodies; no whole-document queue. Marker, fence, lease, hash and guard protections preserved |
| ADR 0132 (assessment diagnostic-only) | **Amend narrowly:** the assessment may be a reconciliation tie-break (decision 9 step 5); no rule, queue or freshness verdict reads it; private-context boundary unchanged |
| ADR 0152 | **Retain** unchanged; key becomes `film.id`. Clarifies ADR 0237 decision 6 (below) |
| ADR 0154 decision 1 (watchlist condition of the cold lane), decision 5 (stored programme or watchlist as membership source) | **Amend:** membership is priority only; membership comes from the indexed Watchlist projection. Decisions 3 and 4 **retained** in meaning: last-known priority within 36 hours and "a new generation changes priority only", with the mechanism derived from the last authoritative Availability publication |
| ADR 0162 | **Retain** |
| ADR 0165 | **Retain**, intents keyed by `film.id` |
| ADR 0197 decision 1 (40% share), 2, 3 | **Retain** (order of recovery candidates by cohort time, then the ordinary order) |
| ADR 0197 decision 4 (composition with migration) and decision 5 (hard cap) | **Amend:** R2 (free slots may serve recovery when ordinary ready work is exhausted) and M2; its tests and diagnostics change accordingly |
| ADR 0201 (recovery admits stored Letterboxd id) | **Amend in part:** intent keyed by `film.id`; the stored id is a source reference |
| ADR 0204, 0205 | **Retain** except the hourly ordering-drift writer (retired with the queue) |
| ADR 0193, 0195 | 0195 **retained**; 0193 **supersede in part** (deferred start) after the registry check |
| ADR 0194, 0188, 0131, 0146 | **Retain** |
| ADR 0216 decision 5 rows `personal` and `predictions`, decision 6b (G1) | **Amend:** predictions read by `film.id`; the coverage obligation retires with the Ratings link index |
| ADR 0217 decision 9 (M1) | **Clarify:** the exclusion is temporary with the exit inputs of decision 4; no proof rule changes, no activation |
| ADR 0229 | **Supersede in part:** the D6-A intent (a first prediction without personal-rating history) survives; the work-key bridge, the multi-holder deferral and the ratings-index precondition are replaced by ownership by `film.id` and reconciliation. Deferral with diagnostics stays for unproven identity |
| ADR 0237 decision 6 ("retry exhaustion must clear on refresh") | **Clarify:** exhaustion is recoverable through the existing owner recovery; no automatic reset on a rebuild, an EPG generation or a refresh. This is a clarification of a sentence, not a conflict of intent |

### 14. Interfaces

- **Admission ([ADR 0241](0241-one-film-admission-commits-verified-identity-typed-external-id-state-and-evidence.md), Accepted; AIR-775 delivery):** Predictions consumes `film.id` and the typed external-id states and never creates a Film. `unresolved` is never persisted on a Film, so a Film has no prediction row until it is admitted; `conflict` writes nothing. Predictions needs only the indexed `getById`, `getByLID` and `getByTmdbId` resolution of a historical key and the typed state; the design does not wait for the delivery of the admission cards.
- **AIR-769 (enrichment):** readiness of canonical metadata and credits is a derived input (ADR 0218), and any per-Film metadata version it provides is reused by decision 7. Predictions owns no metadata.
- **AIR-654 and Personal:** a watched fact by `film.id` (proven watched, otherwise `unknown`) and no dependency on Ratings coverage. Until Personal is attributed to `film.id`, the degraded ranking of decision 6 applies.
- **Availability / EPG:** availability and priority by `film.id` from the last authoritative publication. EPG changes priority only.

### 15. Acceptance matrix

Tests on the real schema first; production behavior is claimed only from a bounded read-only observation or a natural run. Existing suites named in the [trace](../evidence/prediction/air-768-actual-state-trace-2026-12-05.md) stay green unless a clause above amends them.

| Scenario | Proof |
| --- | --- |
| Outbreak-type and inverse alias (`tmdb_6950` and `21io`) on one proven Film | One `film.id`; one current; the other spelling is lineage; reads by either key resolve to it |
| Dual equivalent holders | One representative, no regeneration, every version accounted |
| Dual conflicting holders, comparable | Dominating version chosen with an explanation; the other lineage |
| Dual conflicting holders, incomparable or incomplete evidence | Both as lineage, `conflict`, one normal generation writes one current, success clears the marker, failure keeps evidence |
| Stale-only candidates | The chosen version remains stale and enters refresh |
| Comparator ties, quality and freshness | Replay of stored facts gives the same result; raw length, reference count, recent date, `predictedRating` and self-reported confidence never decide; declared and verified are distinguished |
| Unproven or conflicting identity of a holder | Fenced, nothing adopted, nothing generated |
| No rating, no show, no prediction | A prediction is written and read for such a Film |
| Unknown Personal, entirely unavailable Personal | Ranking per decision 6; no eligibility or freshness change; no lost work |
| Rated-only, retained, Diary-only, allowed admissions | Eligible and selected by category order |
| Documentary, concert, lid-only exclusion | Stay excluded; lid-only exit requires its own gate; no dormant activation |
| Stale by profile, contract, prompt; refresh | Compatibility verdict unchanged for existing rules |
| EPG update | Priority and availability change; model input digest and basis unchanged |
| Canonical metadata update with no EPG publication | Next model input changes; the Film is selected |
| Display-only metadata edit | No work created, no invalidation |
| Legacy version without basis | No mass regeneration; a later material change is detected against the observed baseline; the baseline claims no model provenance |
| Redirect, merge, retirement of a Film | Pointer follows the survivor; versions preserved; split restores |
| P2, Q1, F1, R2, M2 | The table of decision 6 as tests, including small N, mixed, only recovery, only migration and the all-hot-in-backoff case |
| Backoff and exhaustion | A backed-off or exhausted higher-priority Film never blocks a ready lower one; ADR 0152 budget and owner recovery unchanged; no implicit reset |
| Held, moved and staged proof | Stage drain, digest-fenced drop, `useHeld`, replay, crash windows |
| Recovery and late submit | A submit after lease loss writes nothing and answers `lease_lost` or `gate_lost` |
| Concurrency and fencing | Two runners, epoch change, gate, per-Film isolation; no duplicate or missed work |
| Bounded memory and statements | Actual held-stage start of AIR-748 as a regression: no collection decode, statement and candidate ceilings hold |
| Retirement | Reader and writer inventory with zero hits for every row of decision 12, then a bounded observation |
| Historical evidence | All AIR-712 evidence and all historical versions remain readable |

### 16. Atomic delivery graph

Each node is its own card with real prerequisites; none is registered or started by this record. No node authorizes a production operation; every apply, backfill, cutover and retirement of data needs its own operation-specific owner authorization.

| Node | Scope | Prerequisites |
| --- | --- | --- |
| P0 | Fixtures and offline harness: holders, Outbreak case, comparator cases, selection cases | none |
| P1 | Inert schema and migration (versions, pointer, lineage, basis, reconciliation, retry or hold); not applied | P0 |
| P2 | Dormant D1 repository: reads by `film.id`, guarded batch writes | P1 |
| P3 | Canonical model-input adapter, material field classification and basis | P0; AIR-769 interface agreed |
| P4 | Comparator and reconciler in dry run, version-level parity report | P0, P2 |
| P5 | Selection planner with composition, dormant, parity against the stored queue as a diagnostic | P2, P3 |
| P6 | Runner and submit on the new contract, behind the cutover marker, inert until cutover | P2, P3, P5 |
| P7 | Apply schema (L2, owner-gated) | P1 |
| P8 | Shadow backfill and reconciliation (L3, owner-gated) | P4, P7 |
| P9 | Parity proof (read-only report) | P8 |
| P10 | Material-input baseline (separately gated) | P3, P9 |
| P11 | Fenced cutover with the old authority serving until P9 passes (L3) | P5, P6, P9, P10 |
| P12 | Retire the queue document, writers, tools, overlay and `limbo` reader | P11 |
| P13 | Retire mutable mirrors, R2 fallbacks, dormant modules and PR #1222 (Coordinator) | P12 |
| P14 | Deferred-start registry check and retirement or D1 control row | P12 |
| P15 | Documentation, runbooks and diagrams current state | P11 |
| P16 | AIR-748 disposition (Coordinator): its OOM fix and implementation are absorbed by P5, P6 and P11 or re-scoped | this record Accepted |

**Rollback boundary.** Until P11 the old authority serves and every node is inert or read-only, so reverting code changes no data. P7, P8 and P10 write new rows beside the old ones and never change old authority. P11 is reversible only until the first post-cutover commit; after it, a version committed under the new authority is retained, and a return to the old authority needs its own owner-approved, fenced procedure that exports those versions back. A code rollback never reverts D1 or R2 data or markers (ADR 0162).

## Alternatives considered

- **Keep the queue document as the selection store** with a smaller footprint or an incremental update. Rejected: it is the cause, not the symptom; it keeps derived state persisted, a global generation serializer and whole-document decodes, and it violates INV-8 and INV-14 (ADR 0237).
- **Keep the multi-holder work-key bridge (ADR 0229) as the permanent planner.** Rejected: it contradicts INV-4, keeps a historical key as ordinary runtime owner and defers every multi-holder Film forever.
- **Regenerate every Film under `film.id` and keep the old only as lineage.** Rejected by the owner direction: it spends model work on the whole catalog and loses valid existing results.
- **Owner picks a rating on every genuine conflict (C1)** or **always regenerate a conflicting Film (C2).** Replaced by the owner's C3 and C3a: choose the best-evidenced existing result, regenerate only when the comparator cannot decide.
- **Immutable bodies stay in R2 behind a D1 pointer.** Rejected: immutability, hash and replay do not require R2, R2 is a runtime dependency today (every save verifies each body there), and a pointer plus display copy duplicates content. Historical objects stay as evidence.
- **A mandatory Cold share, aging or per-category quotas.** Not selected by the owner (Q1); backlog is observed, and starvation, if it appears, is a separate decision.
- **Missing-before-refresh globally across categories.** Not selected (F1 is within a category).

## Consequences

- One mechanism replaces the queue document, its seven writers and its readers; selection is computed from indexed facts and bounded by candidates and statements, which removes the decode cost behind the AIR-748 incident class rather than tuning it.
- Cost: a new relational model, a reconciliation with a comparator, a cutover and a long retirement list. Risk: the comparator quality on legacy versions without evidence (many will be `incomparable`, so C3a will regenerate those Films one by one); the product choice on `unknown` watched ranking; the undetectable change between a legacy generation and the baseline; the unmeasured profile body size. Each is stated, tested or gated above.
- The composition rules change visible behavior: Cold work is no longer starved by backed-off Hot work, recovery and migration can use otherwise empty slots, and the priority order changes from ADR 0035 section 6 to P2.
- Clauses of ADR 0015, 0035, 0078, 0132, 0154, 0197, 0201, 0216, 0229 and the 0193 start are amended or superseded in part only on Acceptance.

## Recovery and migration boundary

This record is documentation only. Reverting it is an ordinary reviewed documentation revert. It authorizes no schema apply, backfill, reconciliation run, baseline, cutover, flag, Scheduled Task, Access change, retry or lease reset, model call, sync, TMDB or Discovery run, or data cleanup, and it resumes neither AIR-748 nor any held card. A later node of the delivery graph has its own owner authorization and recovery boundary. Accepting this ADR authorizes the agreed implementation on ready cards under [AGENTS.md](../../AGENTS.md); production operations stay separately gated.

## Evidence

- **Original decision:** [owner direction, 5 December 2026](https://trello.com/c/rYrPyzwa#comment-6b144da55362a6ca89c343f5).
- **Implementation:** none.
- **Dated verification:** [actual-state trace at `2c5a063`](../evidence/prediction/air-768-actual-state-trace-2026-12-05.md): offline code inspection, no production reads and no test execution. The census figures used for context are the [AIR-712 census of 29 November 2026](../evidence/prediction/air-712-census-2026-11-29.md), a historical claims-known proxy.
- **Uncertainty:** the number of genuine historical conflicts; the live marker, flag and Task-registry state; the profile body size; whether canonical metadata covers every `modelMetadata` field (proved by P3); the behavior of the comparator on real legacy evidence (proved by the dry run of P4).

## Follow-ups

Atomic cards P0 to P16 after the owner's decision; the PR #1222 and AIR-748 dispositions belong to the Coordinator. Registry and the affected references are updated with Acceptance.
