# AIR-723 (ADR 0244 node D0): Film metadata writer inventory and receipt-boundary proof

**Date:** 2026-12-05 (Europe/Madrid). **Card:** [AIR-723](https://trello.com/c/wsB3NpHW). **Decision record:** [ADR 0244](../../adr/0244-universal-film-enrichment-lifecycle-and-receipt-measured-provenance-accounting.md) (Accepted 2026-12-05, option A: U+T, O-1b, O-2a).
**Pinned code:** `main` `a299878f3394fb8015ae849245d59148ad21a82f`. Every `path:line` below is at that SHA.

**Drift note (main `c357cc1af4e80b1a40b69d0f2a5f6ce65fb1059a`, AIR-807):** `main` later added one BUMP site, `src/film-admission-unified.js:301` `unifiedStatements`, receipt-scoped (it closes its batch with `fenced.appliedTail`) and not bundled (dormant). The scanner now counts `appliedTail(` as a receipt tail; the boundary test pins 26 sites (15 bundled receipt-scoped, 3 unscoped, 8 unbundled). The F3 count of 15 bundled receipt-scoped sites is unchanged; appendix A below stays at the pinned SHA.
**Kind:** offline only. Source text, the real migration chain `0001`..`0060` applied to scratch SQLite files, and the real writer and receipt modules on the sqlite3-CLI D1 stand-in. No production read, no Worker, D1, R2 or Cloudflare call, no migration number reserved, no schema applied, no writer run.

## Verdict

| Question | Result |
| --- | --- |
| Is every `writeFilmFacts` / `film_metadata*` writer inventoried with reachability and fence? | **PASS** (section 1, appendix A). Six call sites, five writer files; the reachability of each is a `build.mjs` fact, not a guess. |
| Is the receipt boundary proven as the ADR describes it? | **NOT PROVEN AS WRITTEN. F1 is a blocker for any acceptance that cites `settled`; F2 to F6 are corrections of mechanism wording.** The boundary the ADR relies on (APPLIED tail inside the writer batch) is real and positive-proven; the *protection against a false settle* the ADR assigns to D1 does not exist today and its premise about reconcile is wrong (F1). D1 may proceed offline on the corrected contract in section 4; **no activation (D4, D5c, D6) may rest on it until the D1 negative tests of section 4.3 pass.** |
| D1 actionable without a new architecture decision? | **YES**, with the four corrections below; none changes a decision of the ADR, they change its *wording of mechanism* (see section 4.1). |
| D5a actionable? | **YES**, applicability and blockers in section 5. |
| Any invariant declared PASS that was not proven? | No. Unproven items are listed in section 7 with the exact reason. |

## Reproduce

```bash
git checkout a299878f3394fb8015ae849245d59148ad21a82f   # or any later commit: the test then names what moved
node scripts/film-writer-inventory.mjs --sha a299878f3394fb8015ae849245d59148ad21a82f --markdown   # appendix A, byte for byte
node tests/film-enrichment-d0-boundary.mjs                                                         # Part A static pins, Part B executed fixtures
```

`tests/film-enrichment-d0-boundary.mjs` is registered in the core suite. It pins the inventory: a new `writeFilmFacts` caller, a new `film_metadata*` SQL writer, a module entering or leaving the Worker script, a BUMP site, or the first producer of readback `evidence` fails the test until this document is updated. Its `GAP` assertions record behaviour D1 must change; they are expected to change deliberately with D1.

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
| B0 schema facts | positive | `canonical_revision` has columns `kind,id,revision,updated_at` only; `canonical_write_receipt` has no `measure_*`; `film_metadata_provenance_control` has `id,mode,revision,updated_at,updated_by`; eleven triggers on the receipt table; the control mode is `off -> enforce -> hold -> enforce` and **never returns to `off`** |
| B1 writer through receipt | positive | one writer batch; statements end `BUMP`, `APPLIED` UPDATE, `changes()>=1`; receipt `applied`, `applied_revision = planned_revision + 1`. **The BUMP binds no request id.** |
| B2 no-op | positive | pre-plan no-op writes no receipt (`state:'noop'`); a no-op that reaches the writer opens no batch and the receipt ends `unknown`/`atomic_mark_missing`, revision unchanged |
| B3 plain BUMP, no effect | **GAP-1** | a batch of fence, revision proof, plain BUMP and the applied tail with **no data statement is accepted**: receipt `applied` at planned+1, no row written |
| B4 two bumps | negative | an unrelated later revision cannot pair with an earlier plan: the tail matches no row, `changes()>=1` fails, the whole batch (both bumps) rolls back |
| B5 evidence from `pending` | **GAP-2** | an overdue `pending` receipt whose readback carries valid `evidence` is moved straight to `applied`, with no `unknown` step and with the target at revision 0 |
| B6 real `film_facts` readback | negative | with the content already stored, the real operation returns a digest, so the overdue `pending` is **not** settled: it is abandoned `content_match_unproven` |
| B7 state machine | positive | `pending` may move to `applied` and `unknown`; `failed` and `unknown` may move to `applied`; `failed` may **not** move to `unknown`; `applied` and `abandoned` are terminal |
| B8 reconcile selection | positive | `listReceipts` returns an overdue receipt of every non-terminal state, `pending` included |

Static (Part A): `evidenceProducers` is **empty**: no code outside `src/canonical-receipts.js` builds the `evidence` object that `mark_applied` requires. The exact-proof settle therefore exists in the module and is **unreachable for every production operation today**.

## 3. Findings

| ID | Finding | Evidence | Consequence |
| --- | --- | --- | --- |
| **F1** | ADR 0244 decision 15 says "if the existing reconcile ever settles a stale `pending` receipt, the slice first moves it to `unknown` (to be proven in D0)". Proven: **reconcile does settle `pending` directly** (`reconcileReceipts` lists every non-terminal state, `src/canonical-receipts.js:337`; `applyAction` calls `transition(...'applied')` with the row's own state, `:526-528`; the trigger allows `pending -> applied`, `migrations/0019_canonical_write_receipt.sql:112-121`). | B5, B7, B8 | The `settled` separator (accept `settled` only from `failed`/`unknown`) would reject today's reconcile whenever it has valid evidence. D1 must change reconcile to move an overdue `pending` to `unknown` first (the `atomic_mark_missing` transition, `src/canonical-receipts.js:513`), and **must also supply the evidence producer**, because none exists. Without an evidence producer a `settled` row can never be written and the ADR's "historical settle" valid case cannot be demonstrated. This is the blocker for any acceptance that cites `settled`. |
| **F2** | The mandatory request-id witness does not exist: the BUMP is a fixed string and `canonical_revision` has no marker column. The tail guard alone cannot tell which request produced the revision. | B0, B1, B3 | GAP-1 is a DB-level gap, **latent in production** because `writeFilmFacts` returns before the batch on a no-op. D1 must close it as decision 15 says. |
| **F3** | The witness BUMP must reach **15** receipt-scoped BUMP sites in the Worker script (`writeFilmFacts`, `mutateFilm`, `mutatePerson`, `recordPersonState`, `recordLocalizationConflicts`, four in `film-admission.js`, three localization writers, `writeEvidence`, `attachLidTmdb`, `recordLocalizationSources`), plus **3 unscoped sites** (`setFilmMembership`, and two in `mergeFilms`) that need an explicit exemption. Seven more receipt-scoped sites are not in the Worker script (Person membership, `writeRecordEvidence`, dimension retirement, retirement decision). | test A7 | "Mandatory in every scoped atomic path" is a change across the shared `fenced` object, not only `writeFilmFacts`. Safe if the witness variant is added to `fenced` and the test of section 4.3 enumerates sites. |
| **F4** | C1 attribution `measure_gen = (SELECT attempt_gen FROM projection_run ...)` (decision 20) names a column that is **not in the migration chain**. `attempt_gen` exists only in on-hold `migrations/on-hold/0061_catalog_enrichment_episode.sql:34` (ADR 0233, AIR-770 hold). A subquery over a missing column fails at prepare and would fail **every** C1 write. | grep of `migrations/` | D1 must not reference `attempt_gen` in the applied statement. Until 0061 applies, C1 is "measured and unattributed" (decision 20 allows it). The attribution wiring is a separate step after 0061 applies. |
| **F5** | The control fence already exists but only for batches that carry a metadata input: `control` is `null` when `input.metadata===undefined` (`src/canonical-film-writers.js:265`). Decision 15 requires the mode and revision fence for **every** active-mode classification, including the measured zero vector of a `film_facts` call with no metadata. | `:265`, `:340` | New fence statement for the non-metadata case. Not a decision change. |
| **F6** | The provenance control mode set is `off`, `enforce`, `hold` and `off` is one-way (B0, `migrations/0049_film_metadata_provenance.sql:47-54`). Decision 15 speaks of "active mode" and of `measure_mode='off'`. | B0 | `measure_mode` must accept all three values; `unmeasured/mode_off` is a **pre-enforce** state only; `hold` is fill-only and its refusals are counted, so it is a measured mode. |
| **F7** | Dictionary and `metadata_sync` writes have **no run row to name**: `dictionary` fence adds no statement, `metadata_sync` has none. | matrix rows 2, 4, 7 | They are always "measured and unattributed" by design. Report buckets must show it; not a defect. |
| **F8** | ADR 0244 says an EPG `film_identity` unit settles only after every required child has a receipt. The code does not show that predicate: `film_identity` rows are **skipped** by the supersede sweep in Stage 0 (`src/canonical-producer-driver.js:213`, `:241`, "the witness transfer is Stage 1 and is not run here"), and the coverage count is by kind (`COVERAGE_KINDS` `film_facts`, `film_identity`, `src/canonical-producer-store.js:135`, `:218`). | static | D0 cannot confirm the ADR's description of the settlement predicate. It records the verified map in section 6 and **does not rule** on the ADR text. D8c must re-read this before amending. |
| **F9** | The header of `src/canonical-film-writers.js` (`:5`) still says "DORMANT, not bundled". It is bundled and reachable. | build | Stale comment; fix with D3, not part of D0. |

## 4. D1 actionable proof contract (no new architecture decision)

### 4.1 Corrections to the ADR text that D1 must carry (mechanism wording, not decisions)

1. Reconcile must move an overdue `pending` receipt to `unknown` before any readback settle (F1), and an evidence producer must exist for the `film_facts` operations (D1 or D3 scope, to be named in the D1 card).
2. `measure_gen` is nullable and unbound until `attempt_gen` exists (F4); the applied statement never mentions it before then.
3. The control fence covers non-metadata `film_facts` (F5); `measure_mode` is `off|enforce|hold` (F6).
4. The witness variant lives in `fenced` and covers the 15 bundled receipt-scoped sites; the 3 unscoped sites are exempted by name (F3).

### 4.2 Schema facts D1 starts from (real chain, last migration `0060`)

- `canonical_write_receipt` is `STRICT`, 17 columns (the 0039 `operation_key` included), eleven triggers listed in test B0. `ALTER TABLE ... ADD COLUMN` of nullable columns is the 0039 pattern (`migrations/0039_receipt_operation_key.sql`); the 0039/0040 contract checks read `sqlite_master` and are extended by the new migration.
- `canonical_revision` (`migrations/0013_film_person_authority.sql:68`) gets one nullable `last_request_id`.
- `film_metadata_provenance_control` gets `measure_gate` and its own revision; its existing `_transition` trigger requires `revision = OLD.revision + 1` on **every** update, so a gate flip must bump the same revision (it is the same row).
- The migration number is **not** chosen here. The chain is at `0060`, and `migrations/on-hold/` still holds objects numbered `0058` to `0061` from before; numbers are assigned at the D2 apply gate.

### 4.3 Mandatory tests D1 must carry (blocking before D4, D5c, D6)

Each is a pass/fail on the real chain, with the statement that must be refused or accepted:

1. `measured` without the witness, or with a wrong `last_request_id`: rejected.
2. B3 as written (plain BUMP, no effect) followed by `settled` or `measured`: rejected. This is the test that turns GAP-1 into a refusal.
3. An unrelated later bump followed by a stale classification: rejected (extends B4).
4. A historical exact-proof `settled` from `failed` and from `unknown` with the target's revision unchanged: accepted; from `pending`: rejected. Requires the evidence producer (F1).
5. False `unmeasured/mode_off` (live mode is `enforce` or `hold`): rejected; `measured` with a stale control revision, including the zero vector of a no-metadata call: rejected (F5, F6).
6. Reconcile of an overdue `pending` with valid evidence ends `settled` through `unknown`, never directly (F1).
7. One enumeration test over the scanner's `bumpSites`: every receipt-scoped bundled site uses the witness variant; the three unscoped sites are listed exemptions; a new site fails the test.
8. Old-code batch in flight at the gate flip: whole batch rejected, receipt stays `pending`.
9. Gate `off` rows read as unknown legacy coverage; reactivation rewrites nothing.
10. `ALTER` compatibility: the migration applies to the real chain and every existing receipt test (`tests/canonical-receipts.mjs`, `tests/canonical-receipted-writers.mjs`, `tests/receipt-operation-key.mjs`) still passes unchanged.

## 5. D5a applicability and the AIR-697 / ADR 0232 handoff

**Applicable now, offline, compatible with current data** (decision 4 predicates are additive): the following are verified in code and each is a D5a change.

| Fact (path:line) | D5a consequence |
| --- | --- |
| No trigger on `film` INSERT in migrations `0001`..`0060`. The signal triggers are on `film_rated_admission` (`migrations/0047_catalog_enrichment.sql:266`), `discovery_admission` (`migrations/0050_discovery_enrichment_scope.sql:33`, `:45`) and `film_external_id` (`0047:203-221`) | the `present` carrier is new; the trigger itself is D5c, not D5a |
| `SOURCE_SCOPES` is `{rated:['rated'], watchlist:['c3b'], discovery:['discovery'], letterboxd:[]}` and `PART_SCOPES=['c3a']` (`src/catalog-enrichment-store.js:15`, `:18`); `letterboxd` has **no scope**, `c3b` has no emitter | a Letterboxd-sourced signal can never be runnable today; the universal path removes the scope join |
| `runnableSignals` joins an `admitted` signal to an enabled scope and a trusted `tmdb` claim (`src/catalog-enrichment-store.js:123-131`) | a LID-only Film is unselectable until the universal predicates exist; the `present` kind must not require a `tmdb` claim |
| `dueFilms` reads at most `window` 50 Films, `MAX_PAGES` 4 pages per stream (`src/catalog-enrichment-drain.js:18`, `:88`, `:96`), admits a row only through an `enabled` member EXISTS (`:106`) and its streams carry `held=0` (`:91-92`) | O-2a addressed selection and the un-hold of `held` rows are D5a changes |
| `wakeEnrichment` is gated by `ENRICHMENT_CAUSAL` (`src/canonical-mutations.js:68-71`); a bare `INSERT INTO film` does not match | the classifier tokens are an additional accelerator, never the bound (decision 7) |

**Handoff to AIR-697 and ADR 0232 (separately defined, no code in D0):**

- ADR 0232 objects are `migrations/on-hold/0058_watchlist_discovery_handoff.sql` and `0059_watchlist_discovery_ack.sql`; `src/worker.js` already bundles `watchlist-discovery-ack.js` and `watchlist-discovery-settle.js` (`build.mjs`), so the readers exist while the tables are not applied. D5a must **read** the occurrence and acknowledgement summary only through the module that exists, and must treat an absent table as "no obligation" (never an error), so D5a ships before AIR-697's apply without a schema dependency.
- The predicate "usable core metadata" is `core` part `complete`/`complete_with_gaps` **and** the required fields usable by `src/film-readiness.js`; D5a must name the exact field set from that module in its card (it is in the Worker script).
- Negative tests D5a must carry (from the ADR acceptance matrix and the code above): LID-only Film admitted without a `tmdb` claim; paused control consumes nothing; a stale `present` for a redirected Film is closed by the moot rule; a Film with unknown personal or availability fact stays `live`; an obligation behind more than 50 earlier-due Films is selected by `film_id`; an obligation whose core is ready and availability pending gets **no** precedence; an old Worker acknowledging `present` without effect leaves a Film found by the catch-up anti-join.
- **Delivery interface:** D5a is offline code and tests (no migration, no production step); D5b deploys it; the `film` INSERT trigger, `universal_enabled` and the catch-up control row are D5c, an owner operation gate. Migration numbers are assigned there.

## 6. ADR 0228 / 0238 coverage map (verified part only)

- `COVERAGE_KINDS = ['film_facts','film_identity']`, one global count over `canonical_producer_unit_result` of origin `epg` in live states (`src/canonical-producer-store.js:135`, `:139`, `:218`). Freshness, the Footer and the Monitor read it (`src/canonical-producer-run.js:422`, `src/canonical-producer-driver.js:569`).
- The supersede sweep does not settle `film_identity` rows in Stage 0 (`src/canonical-producer-driver.js:213`, `:241`).
- Retiring the EPG metadata and credits children does **not** remove the `film_facts` kind: EPG still sends title, alias and membership facts through it (decision 11 of the ADR keeps availability). So the coverage count by kind is unaffected by the retirement; what changes is the digest content. **Open (F8):** whether any code requires children before a `film_identity` settle; D8c re-reads it.

## 7. Not proven, and why

- Production activity of any path (`metadata_sync` ran or not, scope and flag states, dictionary or chain inputs): no production read was made. Reachability above is bundle membership plus a read call chain.
- Whether `watchlist_film` writes reach `commit()` and wake C1: not exercised (D5a, decision 7 of the ADR).
- Whether the planner re-plans on a plan-epoch change: not read in D0 (D5a catch-up, decision 8).
- Whether every committing write, retry, reconcile and repair path is fenced by a live owner row: **answered for the matrix above** (C1 guards, EPG `chain`/`retry` fence, none for `metadata_sync`, none for `dictionary`); the repair path of `metadata_sync` and the owner route name no run row.
- The exact field set of `src/film-readiness.js` behind "usable core metadata": named for D5a, not enumerated here.
- The size of the un-enriched backlog and the old-versus-derived class census: delivery evidence of D5a/D6, not D0.

## 8. Cost assumptions (estimates, not thresholds; Workers Paid baseline)

- Receipt row: 23 nullable columns plus one on `canonical_revision`: bytes per receipt grow by the column payload; `rows_written` counts index writes. **Measured in D1 evidence**, not assumed here.
- Expected, to be measured in D1: the witness adds **no statement** per scoped batch; it changes the BUMP's text and bound values and the `APPLIED` UPDATE's `SET` list (`RECEIPT_TAIL_STATEMENTS=2` stays, `src/canonical-mutations.js:32`).
- The reconcile change of F1 adds one transition per overdue `pending` receipt that today is replayed or abandoned directly.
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

