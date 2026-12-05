# AIR-723 (ADR 0244 node D0): Film metadata writer inventory and receipt-boundary proof

**Date:** 2026-12-05 (Europe/Madrid). **Card:** [AIR-723](https://trello.com/c/wsB3NpHW). **Decision record:** [ADR 0244](../../adr/0244-universal-film-enrichment-lifecycle-and-receipt-measured-provenance-accounting.md) (Accepted 2026-12-05, option A: U+T, O-1b, O-2a).
**Pinned code:** `main` `a299878f3394fb8015ae849245d59148ad21a82f`. Every `path:line` below is at that SHA.

**Drift note (main `c357cc1af4e80b1a40b69d0f2a5f6ce65fb1059a`, AIR-807):** `main` later added `src/film-admission-unified.js:301` `unifiedStatements`: one revision BUMP, two distinct applied tails, dormant (not in the Worker script). It is a BUMP-inventory reference row only and is **outside** the D18 witness (F3). The scanner now also treats `appliedTail(` as a receipt tail. Appendix A and every `path:line` above stay at the pinned SHA `a299878`; the continuous test asserts semantics, not these counts.

**Kind:** offline only. Source text, the real migration chain (`0001`..`0060` at the pinned SHA) applied to scratch SQLite files, and the real writer and receipt modules on the sqlite3-CLI D1 stand-in. No production read, no Worker, D1, R2 or Cloudflare call, no migration number reserved, no schema applied, no writer run.

## Verdict

| Question | Result |
| --- | --- |
| Is every `writeFilmFacts` / `film_metadata*` writer inventoried with reachability and fence? | **PASS** (section 1, appendix A). Six call sites, five writer files; the reachability of each is a `build.mjs` fact, not a guess. |
| Is the receipt boundary proven as the ADR describes it? | **PARTLY PROVEN, NOT PASS.** Proven: the atomic APPLIED tail inside the writer batch (B1), the tail's own guard against an unrelated later bump (B4), the provenance mode set `off`/`enforce`/`hold` with `off` one-way (B0), and the absence of `attempt_gen` from the active chain (F4). Open for D1, and none of it a production defect: GAP-1, a plain BUMP without an effect settles the receipt (F2, latent), and the F1 correction. **F1 is not a missing evidence producer:** the `pending -> applied` move under supplied evidence is a property of the state machine shown with a synthetic fixture (B5); the real `film_facts` readback returns a digest only (B6) and D0 found no independently durable request/target/digest/applied-revision witness, so the exact-proof branch is unreachable for scoped production paths and the conservative `content_match_unproven` stays. **No activation (D4, D5c, D6) may rest on the witness until the D1 tests of section 4.3 pass.** |
| D1 actionable without a new architecture decision? | **YES.** The corrections of section 4.1 change the wording of mechanism, not a decision of the ADR; the witness is scoped to the D18 operations only (F3). |
| D5a actionable? | **YES**, as inert schema, trigger and control-row migration plus compatibility tests; applicability, capability branches and the handoff are in section 5. Nothing is applied to production by D5a. |
| Any invariant declared PASS that was not proven? | No. Unproven items are listed in section 7 with the exact reason. |

## Reproduce

```bash
# runs from any checkout that contains the scanner: it reads the pinned SHA through `git show`, so no old checkout is needed
node scripts/film-writer-inventory.mjs --sha a299878f3394fb8015ae849245d59148ad21a82f --markdown   # appendix A, byte for byte
node tests/film-enrichment-d0-boundary.mjs                                                         # Part A static pins, Part B executed fixtures
```

`tests/film-enrichment-d0-boundary.mjs` is registered in the core suite and asserts **semantics of the current code and schema** (the scoped routes, the atomic tail, the exact-proof branch, the gate compatibility of the writer tables); it does not pin counts of unrelated sites, the last migration number or the number of triggers, so an unrelated additive migration, an out-of-scope BUMP site or a new unrelated writer does not fail CI (Part C proves this with a perturbed chain and perturbed sources). Facts that were true on the pinned SHA and are not invariants (the exact BUMP, trigger and caller counts, appendix A) are reproduced by the command above, not enforced continuously. Its `GAP` assertions are explicit transition tests that D1 replaces deliberately; they record behaviour, they do not forbid progress.

## 1. Inventory

### 1.1 How reachability was decided

The Worker script is a **concatenation** made by `build.mjs` and `scripts/bundle-scope.mjs`, not an ES import graph. A module can run in production only if its path is a string literal there. `scripts/film-writer-inventory.mjs` computes that set (202 of the 244 `src` files) and agrees with the built `dist/server/index.js` on every marker checked (`metadataSyncOperations`, `applyEpgUnits`, `applyDictionaryUnits`, `catalogPosterRun`, `mergeFilms` present; `dispatch`, `CALLS`, `writeFilmRetirement`, `recordRetirementDecision`, `mergePersons` absent). A runtime call chain below is read from the cited lines; **whether a path actually ran in production is not asserted** (section 7).

### 1.2 Caller to operation to scope to fence matrix

"Fence" is what the batch asserts besides the marker generation (`FENCE`, `src/canonical-mutations.js:25`) and the entity revision (`REVISION`, `:26`). Fence kinds are `chain`, `retry`, `dictionary`, `letterboxd` (`src/canonical-producer-fence.js:3`); `dictionary` adds **no statement** (`:98`).

| # | Caller (path:line) | Origin and operation | Scope of write | Actual fence and guards | Attribution that exists today | In Worker script / entry | ADR 0244 disposition |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | `src/catalog-enrichment-units.js:59` (`kindOf`, kind `facts`) | `catalog_enrichment`, `film_facts`, keyed receipt (`runOperationKey`) | One Film: metadata with provenance, dimensions, localization | No `producerFence`. Guards of the plan inside the batch: lease, control generation, identity, anchor set, plan epoch, provenance mode and revision (`src/catalog-enrichment-units.js:5`, `src/catalog-enrichment-producer.js:19-23`) | `projection_run.lease_id` only; **no `attempt_gen` column exists** (F4) | Yes. `catalog-enrichment-drain.js` to `CatalogEnrichmentWorkflow` (`runCatalogEnrichmentWorkflow` in `wrangler.jsonc` `workflows`) | Retained as the single automatic writer (decision 1) |
| 2 | `src/canonical-producer-adapters.js:159` (`applyFilmFacts`) | caller-supplied `origin` (`epg`, `dictionary`), `film_facts` | One Film, any facts | Fence of the calling chain: `chain` (owner epoch), `retry`, or `dictionary` (**no statement**) | EPG: run lineage from the fence; dictionary: none | Yes. `ProducerWorkflow` via `canonical-producer-driver.js:64` | EPG metadata input retires (D8c); EPG availability and alias facts stay |
| 3 | `src/canonical-producer-adapters.js:112` (`filmFactsOperation.replay`) | same operation, replay of a stored receipt | same Film | same fence as the original call (the env of the reconcile) | same | Yes (inline reconcile, `reconcileOwnOrigin`) | same |
| 4 | `src/canonical-metadata-sync-producer.js:354` (`applyFacts`) and `:173` (`factsKindOperation.replay`) | `metadata_sync`, `film_metadata` and `film_sync_state` | One Film: Letterboxd page and Wikidata metadata, sync clocks | Marker generation only; no run row, no lease. The step is skipped when the Watchlist pin is `d1` (`src/worker.js:1432`, `snapshotPin?[]`) | none | Yes. `src/worker.js:1478` `CanonicalMetadataSync.applyMetadataSync`, reachable through `/api/sync/metadata` (`src/worker.js:2755`, `:3065`) and `epg-orchestration.js:405` | Retire (D8d2); reachable today |
| 5 | `src/admin/film-metadata-route.js:235` (`filmMetaApply`) | `owner_route` | One Film, one owner action | `expectedRevision` CAS; **no receipt**, an immutable `film_metadata_owner_command` row (`:215`, `src/canonical-film-writers.js:272`) | the command row | Yes (owner route) | Retained unchanged; counted from its own row |
| 6 | `src/canonical-producers.js:144`, `:208`, `:236` (`planFilmWrite`, `CALLS`, `RECONCILE`) | none | reference by name, not a call | n/a | n/a | **No. Not in the Worker script; nothing imports it.** `dispatch` and `CALLS` are absent from `dist` | Dead for production. Retire as dormant code (D8d2); no cutover evidence needed |
| 7 | `src/canonical-dictionary-producer.js` | `dictionary`, through row 2 | One Film | `dictionary` fence (no statement) | none | Yes | **Passes no `metadata` input at all** (the file has no `metadata` token outside comments; test A3). Nothing to retire for provenance |

Other writers of `film_metadata` rows, none through `writeFilmFacts` (appendix A, SQL table):

| Path | What it does | Receipt | In Worker script / reachable |
| --- | --- | --- | --- |
| `src/canonical-mutations.js:359`, `:405`, `:409` (`mergeFilms`, `reconcile`) | moves or drops the retired Film's row on merge | none; two plain `BUMP`s (`:368`, `:369`) | Yes, merge route |
| `src/canonical-repository.js:201`, `:202`, `:244` (`writeFilm`, `retireFilm`) | whole-row replace and retire | none | The module is in the script only for `PROTECTED_ROW_SQL`; **`createCanonicalRepository` has no `src` caller** (test A4), it runs from `scripts/d1-backfill.mjs` and `scripts/offline-import.mjs` only |
| `src/film-metadata-provenance.js` (`FIELD_UPSERT`, history, `reconcileMetadata`) | statements built for `writeFilmFacts` and merge | via the caller | via rows 1 to 5 |
| `catalogPosterRun` (`src/discovery.js:704`), `src/catalog-poster-weekly.js:201` | `discovery_admission.poster`, R2 negatives and outbox | none | Yes; not a `film_metadata` writer, listed for the poster disposition of the ADR |

### 1.3 Write, retry, reconcile, repair per writer

| Writer | First write | Retry of the same request | Reconcile of an overdue receipt | Repair |
| --- | --- | --- | --- | --- |
| C1 `facts` | `receiptedWrite` atomic, keyed | `replay` re-plans from the unit input; stale revision goes through `revalidate` | `filmFactsOperation.readback` returns `digest`, never `evidence` (F1) | per-part state rows (`deferred_repair`) |
| EPG `film_facts` | `applyFilmFacts` | inline `reconcileOwnOrigin` after the run | same readback | `retry` fence (`canonical-producer-workflow.js:712`), repair outcome (migration 0060) |
| `metadata_sync` | `applyFacts` | `replay`, carried `metadataSyncIntent` in the sync run | same readback shape (`:161`) | next sync step |
| Owner route | CAS on `expectedRevision` | caller retry with the same command row | none | owner action |

## 2. Receipt boundary: what is proven

Executed on the real chain (`tests/film-enrichment-d0-boundary.mjs`, Part B):

| Fixture | Kind | Result |
| --- | --- | --- |
| B0 schema facts | baseline, with D1 transition assertions | the receipt table is guarded by the transition, immutability, no-delete and operation-key triggers (asserted by name, count not pinned); `canonical_revision` has the baseline columns `kind,id,revision,updated_at` and **no request-id witness column** (GAP-W, a D1 transition assertion); `canonical_write_receipt` has no `measure_*` column (GAP-M); `film_metadata_provenance_control` has `mode` and `revision` and no `measure_gate` (GAP-G); the control mode is `off -> enforce -> hold -> enforce` and **never returns to `off`**. `attempt_gen` is absent from `projection_run` on the pinned chain: that absence is **pinned historical evidence** (F4) and is **not** asserted on the current chain, where the independent ADR 0233 episode migration may add it |
| B1 writer through receipt | positive | one writer batch; statements end `BUMP`, `APPLIED` UPDATE, `changes()>=1`; receipt `applied`, `applied_revision = planned_revision + 1`. **The BUMP binds no request id.** |
| B2 no-op | positive | pre-plan no-op writes no receipt (`state:'noop'`); a no-op that reaches the writer opens no batch and the receipt ends `unknown`/`atomic_mark_missing`, revision unchanged |
| B3 plain BUMP, no effect | **GAP-1** | a batch of fence, revision proof, plain BUMP and the applied tail with **no data statement is accepted**: receipt `applied` at planned+1, no row written |
| B4 two bumps | negative | an unrelated later revision cannot pair with an earlier plan: the tail matches no row, `changes()>=1` fails, the whole batch (both bumps) rolls back |
| B5 evidence from `pending` (synthetic fixture) | **GAP-2, state machine only** | the fixture **builds the evidence object from the input receipt itself** and the overdue `pending` receipt is then moved straight to `applied`, with no `unknown` step and with the target at revision 0. This shows what `applyAction` accepts; `validEvidence` checks the tuple against the receipt and does **not** prove that a durable effect was observed. It is not a reachable production effect (see B6 and F1) |
| B6 real `film_facts` readback | negative | with the content already stored, the real operation returns a digest and never `evidence`, so the overdue `pending` is **not** settled: it is abandoned `content_match_unproven`. This conservative behaviour is kept |
| B7 state machine | positive | `pending` may move to `applied` and `unknown`; `failed` and `unknown` may move to `applied`; `failed` may **not** move to `unknown`; `applied` and `abandoned` are terminal |
| B8 reconcile selection | positive | `listReceipts` returns an overdue receipt of every non-terminal state, `pending` included |

Static (Part A): no code outside `src/canonical-receipts.js` builds the `evidence` object that `mark_applied` requires (the scanner reports `evidenceProducers`: none on the pinned SHA). The exact-proof branch therefore exists in the module, is exercised only by synthetic fixtures, and is **unreachable for every scoped production operation today**. The test asserts the semantic fact (the real `film_facts` readback of both producers returns a digest, B6), not that nobody may ever add a witness.

## 3. Findings

| ID | Finding | Evidence | Consequence |
| --- | --- | --- | --- |
| **F1** | ADR 0244 decision 15 prescribes the `pending -> unknown` separator "if the existing reconcile ever settles a stale `pending` receipt". Observed: the state machine **does** allow `pending -> applied` when the readback supplies valid `evidence` (`reconcileReceipts` lists every non-terminal state, `src/canonical-receipts.js:337`; `applyAction` runs `transition(...'applied')` with the row's own state, `:526-528`; migration 0019 permits it, `0019_canonical_write_receipt.sql:112-121`). Both `reconcileReceipts` (`:674`) and the existing-request branch of `receiptedWrite` (`:624`) go through `applyAction`. **But no production operation can supply that evidence:** B5 builds it from the receipt, B6 shows the real readback returns a digest, and `validEvidence` validates shape and values against the receipt, it does not prove an observed durable effect. D0 identified **no** existing independently durable request/target/digest/applied-revision witness; matching content, a matching revision, receipt inputs or `last_request_id` alone are not one. Atomic current writers leave an already-applied receipt when the effect commits. | B5, B6, B7, B8; `evidenceProducers` | **Retain** `content_match_unproven` and today's conservative behaviour. **Do not** add an evidence producer for `film_facts`: it could manufacture a historical proof. D1 keeps the conditional contract of decision 15 and proves it **offline with synthetic cases**: the separator (`settled` only from `failed`/`unknown`; a `pending` receipt moves to `unknown` first), valid evidence accepted, and false, foreign and stale evidence refused, with the transition CAS, the current attempt and a re-read on a race (section 4.3). A real readback source is introduced only if a later card names an independently durable witness; no new ledger and no forced production acceptance. This does not reopen U+T. |
| **F2** | The request-id witness does not exist: the BUMP is a fixed string and `canonical_revision` has no marker column, so the tail guard alone cannot tell which request produced the revision. GAP-1 is a DB-level gap, **latent in production** because `writeFilmFacts` returns before the batch on a no-op. | B0, B1, B3 | D1 closes it **for the D18 operations only** (F3), as decision 15 says. |
| **F3** | **The witness is scoped to D18, not to every receipt-carrying writer.** ADR 0244 includes only the receipted `film_facts` and `film_metadata` operations of `epg`, `catalog_enrichment`, `metadata_sync` and `dictionary`. Scoped routes (all through `writeFilmFacts` with a `receiptMark`): `catalog-enrichment-units.js:59` (`kindOf`), `canonical-producer-adapters.js:159` (`applyFilmFacts`, origins `epg` and `dictionary`) and its replay `:112`, `canonical-metadata-sync-producer.js:354` (`applyFacts`, operation `film_metadata`) and its replay `:173`. **Outside the witness:** the owner route (no receipt), `mergeFilms`, `mutateFilm` (credits), Person writers, localization writers, admission, evidence and every other receipt kind; `film_sync_state` is **not** in D18 merely because `factsKindOperation` shares the writer with `film_metadata`, D1 must separate the two operations. `writeFilmFacts` takes `receiptMark` as optional: the scoped variant must be selected by origin and operation, not by the presence of a tail. The dormant `unifiedStatements` (`src/film-admission-unified.js:301`) has **one** revision BUMP and **two** distinct applied tails, so a single `last_request_id` cannot witness both receipts; it is outside the witness and D1 must prove it works unchanged under `require`. | A1, A4 (semantic), `fenced`, `writeFilmFacts` | D1 adds a **scoped witness variant** in `fenced` and tests: the gate and trigger predicates; unrelated receipt kinds and the dual admission tails unchanged under `require`; all replays of the scoped operations. **Stale witness:** an unscoped later revision bump must not leave a usable witness; D1 either clears it or binds it to its revision (the witness is valid only for the exact `revision` it was written with) and carries the invariant and a negative test. The scanner keeps the complete BUMP inventory as reference (26 sites today); D1 does **not** classify all of them. |
| **F4** | C1 attribution `measure_gen = (SELECT attempt_gen FROM projection_run ...)` (decision 20) names a column that is **not in the migration chain**: `attempt_gen` exists only in on-hold `migrations/on-hold/0061_catalog_enrichment_episode.sql:34` (ADR 0233, AIR-770 hold). A subquery over a missing column fails at prepare and would fail **every** C1 write. | grep of `migrations/` at the pinned SHA (historical); the test exercises both the absent and the present schema | The applied statement never names `attempt_gen` unless a **capability check** proves the column and its lease: D1 reads the actual `projection_run` schema (and the lease row) and takes the attributed branch only on that proof, not on a held filename or a version number. Otherwise C1 is "measured and unattributed" (decision 20 allows it). No dependency on AIR-738 is introduced, and the attribution is not lost permanently: when the capability appears, later writes attribute. D1/D3 interface: D1 owns the capability predicate and the unattributed branch; D3 owns wiring the attributed branch once the predicate holds. |
| **F5** | The control fence already exists but only for batches that carry a metadata input: `control` is `null` when `input.metadata===undefined` (`src/canonical-film-writers.js:265`). Decision 15 requires the mode and revision fence for **every** active-mode classification, including the measured zero vector of a `film_facts` call with no metadata. | `:265`, `:340` | New fence statement for the non-metadata case. Not a decision change. |
| **F6** | The provenance control mode set is `off`, `enforce`, `hold` and `off` is one-way (B0, `migrations/0049_film_metadata_provenance.sql:47-54`). Decision 15 speaks of "active mode" and of `measure_mode='off'`. | B0 | `measure_mode` must accept all three values; `unmeasured/mode_off` is a **pre-enforce** state only; `hold` is fill-only and its refusals are counted, so it is a measured mode. |
| **F7** | Dictionary and `metadata_sync` writes have **no run row to name**: `dictionary` fence adds no statement, `metadata_sync` has none. | matrix rows 2, 4, 7 | They are "measured and unattributed" by design. Report buckets must show it; not a defect. |
| **F8** | ADR 0244 says an EPG `film_identity` unit settles only after every required child has a receipt. The code does not show that predicate: `film_identity` rows are **skipped** by the supersede sweep in Stage 0 (`src/canonical-producer-driver.js:213`, `:241`, "the witness transfer is Stage 1 and is not run here"), and the coverage count is by kind (`COVERAGE_KINDS` `film_facts`, `film_identity`, `src/canonical-producer-store.js:135`, `:218`). | static | D0 cannot confirm the ADR's description of the settlement predicate. It records the verified map in section 6 and **does not rule** on the ADR text. D8c must re-read this before amending. |
| **F9** | The header of `src/canonical-film-writers.js` (`:5`) still says "DORMANT, not bundled". It is bundled and reachable. | build | Stale comment; fix with D3, not part of D0. |
| **F10** | Chain **active-epoch attribution** and **retry exclusion** are different facts. `ownerAssertSql` proves an `active` owner of the exact `programme_run_id`, `owner_epoch`, `claim_nonce` and `input_generation` (`src/canonical-producer-fence.js:90-92`): under the `chain` fence the epoch is authoritatively known. `retryGateSql` (`:82`) proves only the **absence** of a `pending`/`active` owner for the programme run plus the published authority (`mode d1`, `cutover open`, same run and generation): it names **no** owner, so a `retry` write is attributed to a run and an input generation, **not** to an epoch. | `src/canonical-producer-fence.js:82`, `:90` | D1 records, per write, exactly what is authoritatively known: `chain` = run + generation + epoch; `retry` = run + generation, epoch **unattributed**; `dictionary`, `metadata_sync`, C1 without capability = unattributed. Where the required evidence is absent the bucket says `unattributed`; nothing is inferred, and **no epoch is ever invented for a `retry` write**: its proven lineage (run + generation) stays distinct from the unknown owner epoch. **D3 must use one consistent lineage key** (run + input generation, plus the epoch only where `chain` proves it) for freezes and residuals, so a retry write and the chain write it repairs are never counted as two different lineages or merged by a guessed epoch. |

## 4. D1 actionable proof contract (no new architecture decision)

### 4.1 Corrections to the ADR text that D1 must carry (mechanism wording, not decisions)

1. Reconcile keeps today's conservative behaviour (`content_match_unproven`); D1 proves the `pending -> unknown` separator and the evidence checks **offline with synthetic cases** and adds **no** evidence producer (F1).
2. `measure_gen` is nullable and bound only when a capability check proves `attempt_gen` and its lease (F4); chain attribution is run + generation + epoch, retry attribution is run + generation only (F10).
3. The control fence covers non-metadata `film_facts` (F5); `measure_mode` is `off|enforce|hold` (F6).
4. The witness is a **scoped variant** for the D18 operations, selected by origin and operation, bound to the revision it witnesses; every other receipt kind and writer is unchanged (F3).

### 4.2 Schema facts D1 starts from (real chain, last migration `0060` at the pinned SHA)

- `canonical_write_receipt` is `STRICT`, 17 columns (the 0039 `operation_key` included), a set of guard triggers (the transition, immutability, no-delete and operation-key triggers are asserted by name in test B0; the count is not pinned). `ALTER TABLE ... ADD COLUMN` of nullable columns is the 0039 pattern (`migrations/0039_receipt_operation_key.sql`); the 0039/0040 contract checks read `sqlite_master` and are extended by the new migration.
- `canonical_revision` (`migrations/0013_film_person_authority.sql:68`) gets nullable witness columns that bind the request id to the exact revision it produced (F3, stale-witness invariant).
- `film_metadata_provenance_control` gets `measure_gate` and its own revision; its existing `_transition` trigger requires `revision = OLD.revision + 1` on **every** update, so a gate flip must bump the same revision (it is the same row).
- The migration number is **not** chosen here. The chain is at `0060`, and `migrations/on-hold/` still holds objects numbered `0058` to `0061` from before; numbers are assigned at the D2 apply gate.

### 4.3 Mandatory tests D1 must carry (blocking before D4, D5c, D6)

Each is a pass/fail on the real chain, with the statement that must be refused or accepted:

1. D18 `measured` without the witness, or with a wrong request id or a witness bound to another revision: rejected.
2. B3 as written (plain BUMP, no effect) followed by `settled` or `measured`: rejected. This turns GAP-1 into a refusal.
3. An unrelated later bump (scoped or unscoped) followed by a stale classification: rejected, and the stale witness is cleared or bound to its revision and cannot be reused (precise invariant, negative test).
4. The separator with **synthetic** valid evidence: `settled` from `failed` and from `unknown` accepted, from `pending` rejected; **false, foreign and stale** evidence refused; the transition CAS, the current attempt and the re-read on a race are exercised through **both** `reconcileReceipts` and the existing-request branch of `receiptedWrite`.
5. False `unmeasured/mode_off` (live mode is `enforce` or `hold`): rejected; `measured` with a stale control revision, including the zero vector of a no-metadata call: rejected (F5, F6).
6. An overdue `pending` receipt with synthetic valid evidence ends `settled` through `unknown`, never directly; with no evidence it stays abandoned `content_match_unproven` (F1).
7. Scoped-route test: every route of F3 (`kindOf`, `applyFilmFacts`, `applyFacts` and the replays) uses the scoped variant; the owner route, `mergeFilms`, `mutateFilm`, Person, localization and admission writers, including the dual-tail `unifiedStatements`, work **unchanged** under `require`; `film_sync_state` is not under the witness.
8. Old-code batch in flight at the gate flip: whole batch rejected, receipt stays `pending`.
9. Gate `off` rows read as unknown legacy coverage; reactivation rewrites nothing.
10. `ALTER` compatibility: the migration applies to the real chain and every existing receipt test (`tests/canonical-receipts.mjs`, `tests/canonical-receipted-writers.mjs`, `tests/receipt-operation-key.mjs`) still passes unchanged.
11. Capability branch: with no `attempt_gen` column the C1 statement is accepted and unattributed; with a fixture schema that has the column and its lease it is attributed; a held filename or version number does not select the branch (F4).

## 5. D5a applicability and the AIR-697 / ADR 0232 handoff

**Applicable now, offline, compatible with current data** (decision 4 predicates are additive): each row is verified in code and is a D5a change. D5a delivers **inert** schema, trigger and control-row migration objects plus compatibility tests; D5b deploys code; **D5c applies after D5b and the D1 proof** (no production apply in D5a).

| Fact (path:line) | D5a consequence |
| --- | --- |
| No trigger on `film` INSERT in migrations `0001`..`0060`. The signal triggers are on `film_rated_admission` (`migrations/0047_catalog_enrichment.sql:266`), `discovery_admission` (`migrations/0050_discovery_enrichment_scope.sql:33`, `:45`) and `film_external_id` (`0047:203-221`) | the `present` carrier and its trigger are new objects; written inert in D5a, applied in D5c |
| `SOURCE_SCOPES` is `{rated:['rated'], watchlist:['c3b'], discovery:['discovery'], letterboxd:[]}` and `PART_SCOPES=['c3a']` (`src/catalog-enrichment-store.js:15`, `:18`); `letterboxd` has **no scope**, `c3b` has no emitter | a Letterboxd-sourced signal can never be runnable today; the universal path removes the scope join |
| `runnableSignals` joins an `admitted` signal to an enabled scope and a trusted `tmdb` claim (`src/catalog-enrichment-store.js:123-131`) | a LID-only Film is unselectable until the universal predicates exist; the `present` kind must not require a `tmdb` claim |
| `dueFilms` reads at most `window` 50 Films, `MAX_PAGES` 4 pages per stream (`src/catalog-enrichment-drain.js:18`, `:88`, `:96`), admits a row only through an `enabled` member EXISTS (`:106`), and its streams carry `held=0` (`:91-92`) | O-2a addressed selection and the un-hold of `held` rows are D5a changes; the handoff keeps the **active/`check_anchors` due stream** and backed-off or typed-blocked rows exactly as they are |
| `wakeEnrichment` is gated by `ENRICHMENT_CAUSAL` (`src/canonical-mutations.js:68-71`); a bare `INSERT INTO film` does not match | the classifier tokens are an accelerator, never the bound (decision 7) |

**Usable-core predicate: the ADR 0244 decision 7 conjunction, exactly.** The building blocks exist in `src/film-readiness.js`: `CORE_FIELDS = year, runtime, synopsis, poster, url, genres` and `usableCoreField` (`:9`, `:22`); `catalogReady` (`:57`) is true when the Film has a **stable alias** and the display section is ok and **any one** core field is usable (`:62`), `false/no_core_metadata` only when **every** core field is typed `absent` (`:64`), otherwise `unknown`. That function alone is **not** the decision 7 predicate. Decision 7 (amending ADR 0232 decision 6) evaluates, per Film and keyed by `film.id`: the C1 `core` part is `complete` or `complete_with_gaps` **AND** the required fields are usable according to the readiness derivation, **or** the missing field has an **explicitly typed truthful source absence**. Consequences D5a must keep: a terminal part alone is not usable metadata; usable fields without a terminal `core` part are **not** ready (one usable field with an unfinished or non-terminal `core` is not ready); a typed source absence is reported as typed absence, **distinct from usable metadata and distinct from ready**; an unreadable or pending state stays unsettled and visible, never success. The exact field set is the one the existing derivation uses and is not widened.

Acceptance fixtures (D5a engineering check, all on the real predicate): (a) `core` complete and one usable field, alias stable: ready; (b) **one usable field and `core` unfinished or non-terminal: not ready**; (c) `core` terminal and every field typed absent with a truthful source absence: typed absence, **not** ready and not usable; (d) `core` terminal, unknown fields: unsettled; (e) all six absent without a typed source absence: not ready.

**Handoff to AIR-697 and ADR 0232 (separately defined, no code in D0):**

- ADR 0232 objects are `migrations/on-hold/0058_watchlist_discovery_handoff.sql` and `0059_watchlist_discovery_ack.sql`; the readers `watchlist-discovery-ack.js` and `watchlist-discovery-settle.js` are already bundled while the tables are not applied.
- **Capability branches, not "no obligation".** `readAckSchema` (`src/watchlist-discovery-ack.js:43`) returns `{ok:true,present:false}` for a **proven complete absence** (no ack object in the catalogue), `{ok:false,reason:'malformed'}` for a partial or inexact schema, and `{ok:false,reason:'unavailable'}` for an unreadable database or catalogue. Only the first is inert compatibility (D5a ships before AIR-697's apply without a schema dependency). **Partial schema, an unreadable catalogue and a failed occurrence read are unknown, never absence:** unknown is never turned into authoritative personal absence or into SLA success, the O-1b unknown stays **live**, and D7 still requires an active S13/AIR-743.
- **A known unsettled occurrence is a positive fact, not unknown.** Under decision 5 (D5) a Film with a **known** unsettled ADR 0232 occurrence has a positive personal fact, and under decision 6 (D6, O-2a) it is the **addressed candidate source**. Its readiness or availability outcome may still be pending or unknown, but the occurrence itself is known and the Film stays `live`. If its identity or `core` obligation is due and unfinished (a `film`/`core` part row `due`, or `deferred_repair` with `retry_at` due, or the due `film/*/check_anchors` anchor row), it is selected **by `film_id` ahead of the normal bounded window** (50 Films, 4 pages); an acknowledgement pending **solely for availability** while core is already usable gets **no** precedence, and no new priority rule is introduced.
- **The existing reader and re-arm path, and the D5a check that proves it.** The occurrence and acknowledgement summary is `readHandoffSummary` (`src/watchlist-discovery-ack.js:178`): it returns `{ok:true,present:false}` for proven absence, `{ok:false,reason}` for partial or unreadable state, and for a present schema the capture mode, `pendingHandoff` and the next due acknowledgement (`nextDue`, from `watchlist_discovery_ack` where `state='pending'`). Its consumer is the Discovery tick re-arm (`src/watchlist-discovery-intent.js:61`, with `advanceHandoff` at `:71`); ADR 0244 decision 7 has the C1 wake read the **same** summary. D5a check, with acceptance: (1) **capture off** (`watchlist_discovery_wake.mode='off'`): already-recorded pending acknowledgements are still read and still keep their Films live and selectable by `film_id`; capture off creates no new occurrence and is not an absence signal; (2) **absent capability** (`present:false`): inert, no selection change, no error; (3) partial/malformed and unavailable: unknown, never absence, never success, never an error that stops core work; (4) a known pending occurrence with due unfinished core is selected ahead of the window, and with core ready and only availability pending it is not.
- Negative tests D5a must carry: LID-only Film admitted without a `tmdb` claim; paused control consumes nothing; a stale `present` for a redirected Film is closed by the moot rule; a Film with an unknown personal or availability fact stays `live`; an obligation behind more than 50 earlier-due Films is selected by `film_id`; **an already-ready, availability-only Film gets no precedence over core work**; backed-off and typed-blocked rows are not selected early; the `active`/`check_anchors` due stream still drains; an old Worker acknowledging `present` without effect leaves a Film found by the catch-up anti-join; each of the three `readAckSchema` outcomes selects its branch; one usable field with non-terminal `core` is not ready; a typed source absence is not ready and not usable; a known pending occurrence stays live and is not reported as unknown.
- **Delivery interface:** D5a is offline code, inert migration objects and tests (no apply, no production step); D5b deploys it; the `film` INSERT trigger, `universal_enabled` and the catch-up control row are applied in **D5c**, an owner operation gate after D5b and the D1 proof. Migration numbers are assigned at that gate. No new owner priority choice is introduced.

## 6. ADR 0228 / 0238 coverage map (verified part only)

- `COVERAGE_KINDS = ['film_facts','film_identity']`, one global count over `canonical_producer_unit_result` of origin `epg` in live states (`src/canonical-producer-store.js:135`, `:139`, `:218`). Freshness, the Footer and the Monitor read it (`src/canonical-producer-run.js:422`, `src/canonical-producer-driver.js:569`).
- **Stage 0 versus Stage 1 (ADR 0228).** What is delivered is Stage 0: the supersede sweep does not settle `film_identity` rows (`src/canonical-producer-driver.js:213`, `:241`: "the witness transfer is Stage 1 and is not run here"). The Stage 1 witness transfer is **undelivered**; the coverage count by kind therefore says nothing about whether any code requires children before a `film_identity` settle, and coverage is **not** inferred unchanged from the kind count.
- Retiring the EPG metadata and credits children does not remove the `film_facts` kind (EPG still sends title, alias and membership facts, decision 11), so the count by kind is unaffected; what changes is the digest content.
- **Open (F8):** whether any code requires children before a `film_identity` settle stays an explicit verified open retirement check, **not** an asserted current settlement guarantee. D8c re-reads it; the residual per-film settlement, isolation and repair proof stays with D8c / AIR-711.


## 7. Not proven, and why

- Production activity of any path (`metadata_sync` ran or not, scope and flag states, dictionary or chain inputs): no production read was made. Reachability above is bundle membership plus a read call chain.
- Whether `watchlist_film` writes reach `commit()` and wake C1: not exercised (D5a, decision 7 of the ADR).
- Whether the planner re-plans on a plan-epoch change: not read in D0 (D5a catch-up, decision 8).
- Whether every committing write, retry, reconcile and repair path is fenced by a live owner row: **answered for the matrix above** (C1 guards, EPG `chain`/`retry` fence, none for `metadata_sync`, none for `dictionary`); the repair path of `metadata_sync` and the owner route name no run row.
- Whether the existing `catalogReady` predicate (any one usable core field plus a stable alias) satisfies ADR 0244 decision 4 for every Film shape: a named D5a engineering check with acceptance (section 5), not decided in D0.
- The size of the un-enriched backlog and the old-versus-derived class census: delivery evidence of D5a/D6, not D0.

## 8. Cost assumptions (estimates, not thresholds; Workers Paid baseline)

- Receipt row: 23 nullable columns plus one on `canonical_revision`: bytes per receipt grow by the column payload; `rows_written` counts index writes. **Measured in D1 evidence**, not assumed here.
- Expected, to be measured in D1: the witness adds **no statement** per scoped batch; it changes the BUMP's text and bound values and the `APPLIED` UPDATE's `SET` list (`RECEIPT_TAIL_STATEMENTS=2` stays, `src/canonical-mutations.js:32`).
- Expected, to be measured in D1: the separator adds at most one transition per overdue `pending` receipt that today is replayed or abandoned directly; no evidence producer, ledger or readback is added.
- Gate flip: one row update of the control row (revision +1).

## Documentation impact

`docs/evidence/catalog-enrichment/film-enrichment-d0-inventory-2026-12-05.md` (this file) and its row in `docs/evidence/README.md`; `scripts/film-writer-inventory.mjs`, `tests/film-enrichment-d0-boundary.mjs`, `scripts/test-classification.mjs`. No reference page changed: no runtime fact, route, flag, schema or contract changed. No ADR changed: F1 to F8 are corrections of mechanism wording recorded here for D1 and D5a; an amendment of ADR 0244 text, if the owner wants one, goes through the ADR gate.

## Appendix A. Generated inventory at `a299878`

Produced by `node scripts/film-writer-inventory.mjs --sha a299878f3394fb8015ae849245d59148ad21a82f --markdown`. The enclosing function is a documented heuristic (nearest column-0 declaration); `bundled` is the `build.mjs` fact of section 1.1.

# Film writer inventory (a299878f3394fb8015ae849245d59148ad21a82f, 244 files)

### writeFilmFacts call sites (6)

| where | function | receiptMark | bundled |
| --- | --- | --- | --- |
| src/admin/film-metadata-route.js:235 | filmMetaApply | false | true |
| src/canonical-metadata-sync-producer.js:173 | factsKindOperation | true | true |
| src/canonical-metadata-sync-producer.js:354 | applyFacts | true | true |
| src/canonical-producer-adapters.js:112 | filmFactsOperation | true | true |
| src/canonical-producer-adapters.js:159 | applyFilmFacts | true | true |
| src/catalog-enrichment-units.js:59 | kindOf | true | true |

### writeFilmFacts references (not calls) (7)

| where | function |
| --- | --- |
| src/canonical-differential-registry.js:29 | DIFFERENTIAL_COVERAGE |
| src/canonical-differential-registry.js:30 | DIFFERENTIAL_COVERAGE |
| src/canonical-differential-registry.js:31 | DIFFERENTIAL_COVERAGE |
| src/canonical-differential-registry.js:32 | DIFFERENTIAL_COVERAGE |
| src/canonical-differential-registry.js:35 | DIFFERENTIAL_COVERAGE |
| src/canonical-producers.js:144 | planFilmWrite |
| src/canonical-producers.js:236 | RECONCILE |

### film_metadata* SQL writers (22)

| where | function | verb | table | bundled |
| --- | --- | --- | --- | --- |
| src/admin/film-metadata-route.js:215 | filmMetaRefresh | INSERT INTO | film_metadata_owner_command | true |
| src/canonical-film-writers.js:78 | METADATA_UPSERT | INSERT INTO | film_metadata | true |
| src/canonical-film-writers.js:244 | planFilmFacts | DELETE FROM | film_metadata | true |
| src/canonical-film-writers.js:249 | planFilmFacts | DELETE FROM | film_metadata | true |
| src/canonical-film-writers.js:272 | planFilmFacts | INSERT INTO | film_metadata_owner_command | true |
| src/canonical-mutations.js:359 | mergeFilms | DELETE FROM | film_metadata | true |
| src/canonical-mutations.js:405 | reconcile | UPDATE | film_metadata | true |
| src/canonical-mutations.js:409 | reconcile | DELETE FROM | film_metadata | true |
| src/canonical-repository.js:201 | writeFilm | DELETE FROM | film_metadata | true |
| src/canonical-repository.js:202 | writeFilm | INSERT INTO | film_metadata | true |
| src/canonical-repository.js:244 | retireFilm | DELETE FROM | film_metadata | true |
| src/film-metadata-provenance.js:131 | HISTORY_SQL | INSERT INTO | film_metadata_history | true |
| src/film-metadata-provenance.js:132 | FIELD_UPSERT | INSERT INTO | film_metadata_field | true |
| src/film-metadata-provenance.js:223 | planMetadataProvenance | UPDATE | film_metadata_field | true |
| src/film-metadata-provenance.js:287 | planMetadataProvenance | UPDATE | film_metadata_field | true |
| src/film-metadata-provenance.js:334 | planMetadataClear | DELETE FROM | film_metadata_field | true |
| src/film-metadata-provenance.js:383 | reconcileMetadata | UPDATE | film_metadata | true |
| src/film-metadata-provenance.js:384 | reconcileMetadata | DELETE FROM | film_metadata_field | true |
| src/film-metadata-provenance.js:400 | reconcileMetadata | DELETE FROM | film_metadata_field | true |
| src/film-metadata-provenance.js:412 | reconcileMetadata | DELETE FROM | film_metadata_field | true |
| src/film-metadata-provenance.js:424 | reconcileMetadata | UPDATE | film_metadata | true |
| src/film-metadata-provenance.js:426 | reconcileMetadata | DELETE FROM | film_metadata_field | true |

### BUMP sites (25)

| where | function | receiptScoped | bundled |
| --- | --- | --- | --- |
| src/canonical-film-writers.js:343 | writeFilmFacts | true | true |
| src/canonical-film-writers.js:414 | setFilmMembership | false | true |
| src/canonical-mutations.js:227 | mutateFilm | true | true |
| src/canonical-mutations.js:261 | mutatePerson | true | true |
| src/canonical-mutations.js:368 | mergeFilms | false | true |
| src/canonical-mutations.js:369 | mergeFilms | false | true |
| src/canonical-person-membership.js:352 | mergePersons | true | false |
| src/canonical-person-membership.js:429 | splitPerson | true | false |
| src/canonical-person-membership.js:472 | rejectKeyRow | true | false |
| src/canonical-person-state.js:223 | recordPersonState | true | true |
| src/canonical-person-state.js:245 | recordLocalizationConflicts | true | true |
| src/canonical-person-store.js:238 | writeRecordEvidence | true | false |
| src/film-admission.js:117 | admitRatedFilm | true | true |
| src/film-admission.js:183 | admitRatedFilmD1 | true | true |
| src/film-admission.js:284 | admitLidOnlyFilm | true | true |
| src/film-admission.js:327 | retainFilm | true | true |
| src/film-dimension-retirement.js:341 | writeFilmRetirement | true | false |
| src/film-dimension-retirement.js:617 | restoreFilmRows | true | false |
| src/film-localization-projection.js:236 | writeFilmLocalizationProjection | true | true |
| src/film-localization-reconciler.js:178 | writeFilmLocalizationReconcile | true | true |
| src/film-localization-reconciler.js:559 | restoreFilmLocalization | true | true |
| src/identity-evidence.js:269 | writeEvidence | true | true |
| src/letterboxd-lid-attach.js:186 | attachLidTmdb | true | true |
| src/localization-sources.js:239 | recordLocalizationSources | true | true |
| src/tmdb-retirement-decisions.js:173 | recordRetirementDecision | true | false |

### receiptTail sites (22)

| where | function |
| --- | --- |
| src/canonical-film-writers.js:310 | writeFilmFacts |
| src/canonical-mutations.js:196 | mutateFilm |
| src/canonical-mutations.js:244 | mutatePerson |
| src/canonical-person-membership.js:331 | mergePersons |
| src/canonical-person-membership.js:405 | splitPerson |
| src/canonical-person-membership.js:465 | rejectKeyRow |
| src/canonical-person-state.js:213 | recordPersonState |
| src/canonical-person-state.js:234 | recordLocalizationConflicts |
| src/canonical-person-store.js:184 | writeRecordEvidence |
| src/film-admission.js:104 | admitRatedFilm |
| src/film-admission.js:166 | admitRatedFilmD1 |
| src/film-admission.js:269 | admitLidOnlyFilm |
| src/film-admission.js:305 | retainFilm |
| src/film-dimension-retirement.js:323 | writeFilmRetirement |
| src/film-dimension-retirement.js:607 | restoreFilmRows |
| src/film-localization-projection.js:221 | writeFilmLocalizationProjection |
| src/film-localization-reconciler.js:157 | writeFilmLocalizationReconcile |
| src/film-localization-reconciler.js:545 | restoreFilmLocalization |
| src/identity-evidence.js:258 | writeEvidence |
| src/letterboxd-lid-attach.js:161 | attachLidTmdb |
| src/localization-sources.js:207 | recordLocalizationSources |
| src/tmdb-retirement-decisions.js:140 | recordRetirementDecision |

### evidence producers (0)

| where | function |
| --- | --- |

