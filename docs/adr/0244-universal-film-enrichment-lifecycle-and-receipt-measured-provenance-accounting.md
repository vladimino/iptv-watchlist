# ADR 0244: Catalog Enrichment is the single automatic Film metadata writer for every admitted Film, and provenance effects are measured in the receipt's applied transition

**Status:** Proposed
**Original decision date:** not decided (Proposed; Product Owner concept direction «T — упрощённый учёт» recorded 2026-12-05 on the card, the ADR itself awaits an ADR-specific decision)
**Recorded at:** 2026-12-05
**Approval source:** not documented (concept direction only: [owner comment](https://trello.com/c/z96Skw6c#comment-6b141a83da9c79cbfd5b4b07); the ADR merge gate still needs the Controller's recorded decision)
**Related work:** [AIR-769](https://trello.com/c/z96Skw6c); neighbours that stay independent: AIR-697, AIR-775 ([ADR 0241](0241-one-film-admission-commits-verified-identity-typed-external-id-state-and-evidence.md), open PR), AIR-768, AIR-774 ([ADR 0240](0240-events-are-d1-owned-relational-facts.md)), AIR-636, AIR-723 to AIR-729 (Freeze)
**Supersedes:** None. It amends ADR 0231 and ADR 0219 decisions 3, 6 and 11 as listed in the clause table; ADR 0211 is retained. ADR 0236 is preserved unchanged.
**Superseded by:** None

## Context

[ADR 0237](0237-d1-native-target-architecture.md) fixes the target: every admitted Film is in every applicable lifecycle process (INV-9), EPG is not an authority for Film metadata (INV-7), eligibility is derived (INV-8), reads are bounded (INV-14) and retirement is part of done (INV-13). This record decides the Film metadata, credits, localization and poster lifecycle and the measurement of its provenance effects. Facts below were read from code at `main` `abd7855`; nothing was run in production, so runtime activity of any path is marked **unverified** and is a precondition of the slice that retires it.

**Writers of `film_metadata` and receipts today (code reading):**

| Writer | Origin / operation | Receipt | Notes |
| --- | --- | --- | --- |
| Catalog Enrichment units (`catalog-enrichment-units.js`) | `catalog_enrichment`, keyed `facts` | keyed (`operation_key`), atomic | the only writer with TMDB, Letterboxd and Wikidata sources; a noop plan returns counts with no receipt |
| EPG Producer `applyFilmFacts` | `epg`, `film_facts` | atomic | `filmFactsOf` copies year, runtime, synopsis, poster, genres and `metadataAt` from the published document; only for Watchlist-listed Films |
| Legacy `metadata_sync` (`worker.js` `metadataSyncStep`, `canonical-metadata-sync-producer.js`) | `metadata_sync`: `film_metadata`, `film_sync_state`, `localization_source`, `localization_conflict`, `film_localization_projection` | atomic | Letterboxd page and Wikidata; 30-day `METADATA_FRESH_MS` refresh; skipped when the Watchlist marker is `d1` (`snapshotPin`) |
| Dictionary producer | `dictionary`, `film_facts` | atomic | whether it ever passes `metadata` is unverified |
| Producer-chain `CALLS` table | none | **none** | builds `film_facts`; whether live is unverified |
| Owner route (`film-metadata-route.js`) | `owner_route` | **none**; own immutable `film_metadata_owner_command` row | counts `owner_actions` |
| Merge transfer (`mergeFilms`) | none | none | moves or drops the retired Film's `film_metadata` |
| `mutateFilm` callers | many | atomic | none of them writes `film_metadata` |
| Weekly poster retry (`catalog-poster-weekly.js`) | `discovery_admission` poster | none | writes D1 `discovery_admission.poster`; R2 `catalog-poster-weekly.json` and `catalog-poster-negatives.json` are mutable operational state |

**Why a Film can be skipped today.**

- C1 selects work only from `catalog_enrichment_state` rows through partial indexes (`dueFilms`). A Film with no state row is invisible to it.
- State rows come only from `admitted` signals, which are emitted by triggers on `film_rated_admission` (scope `rated`) and `discovery_admission` (scope `discovery`), or from a merge.
- There is **no trigger on `film` INSERT** (migrations 0001 to 0057). Membership, scopes (`rated`, `c3a`, `c3b`, `discovery`; `c3b` has no emitter), cutoffs and `held` therefore decide eligibility, which is the opposite of INV-9.
- `held=1` (no enabled membership) removes a Film from the due indexes.
- The post-commit wake `wakeEnrichment` (`canonical-mutations.js`) is gated by a regex on the batch SQL (`ENRICHMENT_CAUSAL`). A bare `INSERT INTO film` and `watchlist_film` do not match. Admission batches wake only because they also touch `film_external_id` or `film_rated_admission`.
- The 15-minute reconcile cron recovers a lost wake and cannot be the proof of AIR-697's ten minutes.
- In current code a normal Sync Watchlist add wakes nothing for Discovery; the handoff objects are in on-hold migrations 0058 and 0059.

**Why the measurement design must change.** [ADR 0231](0231-durable-epg-producer-provenance-measurements.md) (Accepted, not implemented) adds permit, epoch, effect, observation, pass, run and lifetime tables and a group freeze to make provenance counts exact. The Product Owner chose a simplified accounting (T). The code gives a much smaller exact mechanism: both the writer's own batch and the receipt's applied transition are already one atomic statement list.

- `writeFilmFacts` plans first (`planFilmFacts`, counts from `planMetadataProvenance`), then builds the batch (`fenced.head`, guards, statements, `BUMP`) and appends `appliedTail` (the `APPLIED` UPDATE plus `changes()>=1`).
- The `APPLIED` UPDATE is shared by `fenced.appliedTail` and `canonical-receipts.appliedStatements`.
- Receipt-only settlement uses `transition(…'applied')` with no plan.
- No trigger on `canonical_write_receipt` forbids new nullable columns; `_immutable` names fixed columns only, and `_transition` makes `applied` terminal.

## Decision

### Part U. One lifecycle for every admitted Film

1. **C1 is the single automatic writer of Film metadata, credits, localization and posters.** Catalog Enrichment ([ADR 0211](0211-catalog-enrichment-producer.md)) owns the contract. EPG supplies availability and priority only, never Film metadata. Watchlist membership belongs to its own domain and is a priority fact only. The owner route, pins, source anchors and fill-only safety are unchanged.
2. **Eligibility is derived, not registered.** A Film that exists is eligible for C1 until C1 holds a terminal or retrying state for each applicable part. Readiness, freshness and priority come from indexed facts that already exist: `film`, `film_external_id`, `film_metadata_field`, `catalog_enrichment_state`, `watchlist_film`, `film_rated_admission`, the pinned published EPG generation (`relevanceFacts`, `priorityClass`). No new membership registry, scheduler, inbox or periodic upstream refresh is introduced.
3. **Justified control state only.** Retained: the `film/*/check_anchors` state row and per-part rows (leases, retry, cooldown, idempotency, per-part negative results such as `no_poster_on_tmdb` and `tmdb_id_mismatch`), the `enrichment_signal` inbox, the run lease and `catalog_enrichment_run`. These are control state, not a second authority for Film facts.
4. **Creation wake without membership.** One `AFTER INSERT ON film` trigger inserts one `enrichment_signal` (`kind='admitted'`, subject the `film.id`, a source value reserved for this carrier) in the Film-insert transaction. It is the existing inbox, not a new one. Consuming it uses the existing guarded `INSERT OR IGNORE` of the `film/*/check_anchors` row. This removes the dependence on `film_rated_admission` and `discovery_admission` triggers. The signal key shape and the CHECKs are fixed by the schema slice, which must prove the key is idempotent across a merge and a replay.
5. **Post-commit wake covers admission and Watchlist adds.** The `wakeEnrichment` classifier gains a token for the Film insert and one for the Watchlist membership write (`INTO watchlist_film`), because trigger-written signals are invisible to a regex on the batch SQL. Whether the `watchlist_film` write reaches `commit()` is **unverified**; the slice must prove it at the write site and, if it does not, call the same best-effort `kick` after the membership reconcile step. The wake stays best effort; the reconcile cron remains a safety net and its 15-minute period is never the acceptance proof.
6. **AIR-697 timeline (the ten minutes belong to ADR 0232).** For a normal Sync add the C1 path is: slot close, membership write, post-commit kick, drain step. Three cases must each be measured in acceptance: an existing enriched Film (priority only, no new work), an existing un-enriched Film (picked as `live` because `watchlist_film` makes `personal=true`) and a new Film (creation signal plus admission). The ceiling and its start event stay ADR 0232 decision 6; this ADR adds no handoff, wake table or ack and does not activate 0058 or 0059.
7. **Priority is unchanged.** `priorityClass` (`live` when `personal===true` or `available===true`, otherwise `background`, about 1 in 8 units) and the `(cohort, retry_at, due_since, film_id)` order stay. No new tier is introduced. If acceptance shows FIFO inside `live` misses the ten-minute target for a Watchlist add, that is a **separate** priority and delay choice for the owner, not part of this decision (Follow-up F1).
8. **Bounded catch-up with proof and exit.** Existing Films without a state row are seeded by a keyset anti-join of `film` against `catalog_enrichment_state` (page window of the existing `BUDGET.window=50`, at most `MAX_PAGES` pages per drain step). One control row (cursor, last residual, closed_at) is the only new state. It exits when a full pass reaches the end with residual zero. The exit proof is a bounded count over the same keyset. Until it closes, a bounded indexed anti-join of `watchlist_film` against state covers an existing un-enriched Watchlist Film ahead of the full pass. No Watchlist-specific producer exists.
9. **Retirement is part of this decision.** After the catch-up proof: retire scopes, `catalog_enrichment_member`, cutoffs, the `held` semantics that depend on membership, and the flags that gate scopes. The `cohort` column stays as an index key until a measured alternative exists; it is derived from facts when written and is not membership. Identity change, source change, retry and negative expiry keep using `anchor_changed`, `source_changed`, `(retry_at, due_since)` indexes and the per-part negative state.
10. **Policy exclusions.** C1 has no documentary or concert fence and gets none (INV-9). `admissionPolicy` and the lid-only exclusion (ADR 0217 decision 9) are admission and prediction policies; they may lower priority and never remove permanent eligibility.
11. **Interfaces to neighbours.**
    - AIR-775 (ADR 0241): C1 and this ADR address a Film by `film.id` and read typed external-id states; no blocking prerequisite either way. A Film created only through admission is consistent with the creation trigger; if `film_facts` ever gains `requireExisting`, nothing here changes.
    - AIR-768, AIR-774 (ADR 0240) and ADR 0236: independent. Person fairness and isolation stay as in ADR 0228 and ADR 0236.

### Writer and mirror dispositions (applies after parity, one slice each)

| Path | Disposition | Exit condition |
| --- | --- | --- |
| EPG `film_facts` metadata input (`filmFactsOf` `metadata` and `sync`) | Retire the metadata input; EPG keeps availability and title/alias facts it owns | C1 coverage and parity query shows every Watchlist Film has C1-owned fields at least as complete; EPG-origin receipts with metadata effects are zero for a window |
| EPG credits and person units from `peopleOf` | Retire as Film credits writer after C1 `credits` parity; Person units stay governed by ADR 0236 | credits parity with full supported credits and Person fairness unchanged |
| Legacy `metadata_sync` (stage, producer, 30-day refresh) | Retire. The 30-day refresh contradicts ADR 0219 "no unsolicited time-based upstream refresh" | live-activity read shows no `metadata_sync` receipts in a window (**unverified today**); `beginSync` already skips the stage under a `d1` Watchlist pin |
| R2 `metadata.json`, `titles.json`, `people.json` mirrors | Retire; `people.json` has no user-facing reader found | zero ordinary readers proven for each; fallback readers gated by the `d1` reader gate are removed with their tests |
| `discovery_admission.poster` hydration (`catalogPosterRun`, `applyPosters`) | Retire as a poster authority; the poster fact is C1 core `film_metadata.poster` with D1 per-part negatives | poster consumers listed below read canonical `film_metadata.poster`; admission poster stays a discovery payload field only |
| R2 `catalog-poster-weekly.json`, `catalog-poster-negatives.json` | Retire; per-part negatives move to D1 `catalog_enrichment_state` (`no_poster_on_tmdb` with expiry, `tmdb_id_mismatch` without) | outbox and negatives have no reader; `monitor.js`, `enrichment.js` and `admin/posters.js` read D1 |
| Producer-chain `CALLS` `film_facts` | Disposition is a slice-0 finding: retire if unreachable | reachability proof |
| Dictionary `film_facts` metadata | Slice-0 finding: confirm it passes no `metadata`, else retire that input | grep and test |
| Owner route, `owner_route` origin, pins, source anchors, blank-only safe refresh, Russian-first with EN fallback (ADR 0224) | **Retained unchanged** | n/a |

Poster consumers that must read canonical `film_metadata.poster` before the admission poster retires: `catalogPosters`/`posterFor` (Finds), the film page, `catalogMetadataFromD1`, the home grid and `/api/watchlist` composition, and `/api/admin/posters`. Poster publication coordinates with AIR-774 because Event and catalog posters are read by the same publication contract; this ADR changes no publication object.

No EPG or R2 document dependency is carried into D1: C1 never reads `programme.json` or `watchlist.json`; availability comes from the pinned `published_epg_member` generation read only for priority.

### Part T. Provenance effects measured in the receipt's applied transition

12. **The boundary is the receipt's applied transition.** `canonical_write_receipt` gains nullable measurement columns written by the same `APPLIED` UPDATE that is already inside the writer's fenced batch. There is no permit, epoch, effect, pass, run or lifetime table and no accumulator.
13. **Columns (names fixed by the schema slice).** `measure_state` (`measured` | `unmeasured`), `measure_reason` (closed set below), `measure_mode` (`off`|`hold`|`enforce`), `measure_mode_revision`, `measure_run_key` (lease or run attribution) and the `emptyCounts()` fields as `INTEGER` columns: `fills`, `adoptions`, `replacements`, `agreed`, the seven refusals (`owner_kept`, `stored_differs`, `disagreement`, `anchor_changed`, `attributed_kept`, `hold`, `language_kept`), `source_absent`, `same_rank_conflict`, `agreement_stale`, `provenance_mismatch`, `history`, `owner_actions`. Numeric columns, not JSON, so that a `SUM` is exact and a `CHECK` can enforce completeness. This is the smallest shape that satisfies exactness and DB-enforced completeness; a child table would only repeat the receipt key.
14. **Counts come from the final guarded plan.** The writer takes the counts from the plan that built the committed batch (guarded by its revision CAS), not from `prePlanFilmFacts`. Today `writeFilmFacts` builds the receipt tail before planning; the slice reorders it so `appliedTail` receives the final counts, and `receiptTail` stays one statement plus one assertion (`RECEIPT_TAIL_STATEMENTS=2` unchanged).
15. **States and shapes (DB-enforced).**
    - `measured`: all counters NOT NULL and `>= 0`, mode and run key set. A measured zero is therefore a distinct, valid row.
    - `unmeasured`: counters NULL, `measure_reason` from the closed set `mode_off` (requires `measure_mode='off'`), `receipt_only_settle`. Rows applied before the gate keep `measure_state` NULL and are reported as `legacy`; no backfill rewrites them.
    - Measurement columns are non-NULL only when `state='applied'` (table `CHECK`), so a pending or failed receipt cannot carry a stale measurement.
    - A new `BEFORE UPDATE` trigger makes the measurement columns immutable once `applied`. `transition('applied')` (receipt-only settle) writes `unmeasured`/`receipt_only_settle` and nothing else.
16. **Completeness gate, separately activated.** A trigger rejects the move to `applied` of a receipt whose operation is `film_facts` or `film_metadata` and whose origin is in the scoped inventory (`epg`, `catalog_enrichment`, `metadata_sync`, `dictionary`) when `measure_state IS NULL`, only while a one-way `measure_required` flag is set. The flag is a column on the existing `film_metadata_provenance_control` row, not a new table. Flag state is read live; this ADR does not set it.
17. **No unmeasured escape hatch.** `receipt_only_settle` is the only reason an atomic-path writer's receipt may be unmeasured while the mode is active, and it exists because a settle by readback has no plan. The DB cannot distinguish the path, so the guarantees are: the writer test fails when an atomic write with active mode carries `unmeasured`; every report exposes `unmeasured` by reason and AIR-636 acceptance requires `receipt_only_settle` to be zero or individually explained.
18. **Scoped inventory and classification.** Receipted `film_metadata` writers (table in Context) are measured. Owner commands keep their own immutable `film_metadata_owner_command` row and are counted from it, never in C1 or EPG totals. Merge transfer and every `mutateFilm` kind are **out of scope**: they write no per-field decision, and the gate never blocks them or any unrelated write. A noop plan writes no receipt and is a receipt-less **observation**, see decision 21.
19. **Compatibility, replay and rollback.** Older code runs the old `APPLIED` UPDATE; its rows keep `measure_state NULL` (accepted, reported as `legacy`) until the gate is set. Readers use explicit column lists (`COLUMNS` in `canonical-receipts.js` and `receipt-operation-key.js`) so a new column is invisible until added. Replay and readback never rewrite a measurement (immutable). Rollback order is: clear the gate, then roll back code; the reverse order would make an old Worker's applied UPDATE fail, so activation requires proof that no older Worker version is serving. The schema contract checks that read `sqlite_master` (0040) are extended by the migration. Coherence of inputs: the mode and its revision are read in the same snapshot as the plan, so a mode change between plan and commit is caught by the existing guard or recorded as the mode read.
20. **Totals and reports.** Totals are `SUM` over indexed receipts grouped by `(origin, operation, measure_run_key)` (a partial index on measured rows). EPG and C1 totals are separate by origin and no backfill is made. A report is frozen by copying its aggregate into the run's outcome (`canonical_producer_outcome` gets one nullable column; the C1 episode report of ADR 0233 carries the same shape), together with the boundary it covered. Because the live aggregate is authoritative and each receipt carries exactly one run key, a late effect after a freeze is counted exactly once in the live total and displayed as `late_since_freeze = live - frozen`. Receipts are never deleted (`_no_delete`), so lifetime is `SUM(frozen reports) + live open window`; the lifetime scan runs only on an admin read, paged, and its cost is a bounded index range, justified instead of a table.
21. **Receipt-less observations.** A noop plan returns counts with no receipt (refusals, agreed, source_absent and conflicts mostly occur here). There is no exact ledger for them. They are report counters labelled **attempts** or **samples**, with an explicit coverage fraction (decisions visited versus measured) and an `unknown` bucket. A figure is called a lower bound only where dedup is proven; otherwise it is an attempt count. Coherent positive witnesses (an actual `film_metadata_field` or `film_metadata_history` row with the writer's `write_key`) are cited as evidence of existence, not as totals. History keeps the ADR 0231 rule: the writer's own `history` counter is never added to the independent `film_metadata_history` count.
22. **AIR-636 stays pending.** This ADR does not close it. Natural acceptance (refusals, conflicts, pins, language, EPG unknown) is evaluated from the new measurements only after activation. A `CHECK` or absence of opportunity is not a pass. Proposed disposition of EPG-specific criteria when the EPG metadata input retires: they are re-pointed to the C1 origin for refusals, conflicts, pins and language, and the "EPG unknown" criterion is closed as not applicable only by an explicit owner disposition recorded on AIR-636, never automatically.

### Clause dispositions

| Record and clause | Disposition |
| --- | --- |
| ADR 0231 decision 1 (boundary is the applied transition) | **Retained** |
| 0231 decisions 2, 3 (permit, effect row in the same transaction) | **Superseded** by decisions 12 to 16 (columns on the receipt, no permit) |
| 0231 decisions 4, 5 (settle, precedence) | **Amended**: settle is `unmeasured`/`receipt_only_settle`; the applied receipt is the sole authority |
| 0231 decisions 6, 7 (epoch, close-before-revert) | **Superseded**; replaced by the gate and the clear-gate-then-roll-back-code order (decision 19) |
| 0231 decisions 8, 9 (observation and pass tables) | **Superseded** by decision 21 (report counters, no tables) |
| 0231 decision 10 (exact totals, no cap that drops a measurement) | **Retained in intent**: exact numeric columns summed in SQL |
| 0231 decisions 11, 12, 14 (frozen outcome, history rule, admin read) | **Retained**, adapted to decision 20 |
| 0231 decisions 13, 15, 16 (stages, retention, guarantee) | **Superseded** by the delivery graph and decisions 15 to 17 (no keys to prune; receipts are never deleted) |
| 0231 option A, DB-enforced completeness | **Retained** (decisions 15 and 16) |
| ADR 0219 decision 3 (scopes) | **Amended**: scopes, members and cutoffs retire after the catch-up exit (decisions 8, 9) |
| ADR 0219 decision 6 (execution, kick) | **Amended**: the wake classifier gains Film-insert and membership tokens (decision 5); lease, budgets and fairness unchanged |
| ADR 0219 decision 11 (amendments) | **Amended** accordingly; the "no unsolicited time-based upstream refresh" rule is enforced by retiring `metadata_sync` |
| ADR 0211 (C1 producer) | **Retained**; its dependence on scope signals is replaced by decision 4 |
| ADR 0232 (AIR-697) | **Preserved**; no handoff or ack is added (decision 6) |
| ADR 0224 (Russian-first), ADR 0214 (provenance, owner_route, history) | **Preserved**; 0214's D13 count shape becomes the receipt columns |
| ADR 0207 (Letterboxd admission in D1) | **Preserved** |
| ADR 0228 isolation, claim veto, ADR 0233 episode carriers | **Preserved**; migration 0061 stays on hold under AIR-770 |
| ADR 0236 (Person) | **Preserved unchanged** |

## Alternatives considered

- **ADR 0231 as Accepted** (permit, epoch, effect, observation, pass and totals tables). Exact, but a large new mechanism for a gap the receipt's own applied transition already closes. Not selected after the owner chose T.
- **T+ (a lifetime accumulator)** and **R (reconcile after the fact)**. Not designed here; the owner direction excludes them. R cannot give exact atomic counts; T+ adds an accumulator whose consistency must itself be proven.
- **A permanent membership registry for every Film.** Violates compute-first; absence of a state row is derivable.
- **A new scheduler or inbox for creation.** Rejected; one trigger writes the existing inbox.
- **Rely on the 15-minute reconcile for AIR-697.** Rejected: it cannot prove the ten minutes.
- **Keep `metadata_sync` as a second metadata writer.** Rejected by INV-7 and by the time-based refresh it carries.

## Consequences

- One automatic writer contract for Film facts; EPG, `metadata_sync`, admission poster hydration and R2 mirrors retire one at a time with proof.
- The receipt table grows 22 nullable columns plus two triggers and one partial index. Its write cost per `film_facts` receipt grows by the column bytes only; rows_written (including index writes) is measured in slice evidence and is not a threshold on Workers Paid.
- A noop plan keeps no exact ledger. The report is honest about attempts and coverage; the ADR does not promise an exact count of refusals.
- A migration must follow the 0039/0040 pattern (nullable columns, contract check in `sqlite_master`, STRICT types, new triggers).
- Risk: the DB cannot tell a settle from an atomic path; mitigated by tests and per-reason reporting (decision 17).
- Risk: a creation signal for every Film increases the inbox by one row per admission; bounded by admission rate and consumed by the existing drain (50 per loop).
- Unverified runtime facts block specific retirements, not the ADR (table above).

## Recovery and migration boundary

This ADR authorizes nothing in production. Every schema apply, activation, backfill, flag, parity read, cutover and retirement is a separate owner-gated step. Code rollback does not revert D1 columns, triggers, the `measure_required` flag or retired R2 objects.

**Delivery graph (no migration numbers reserved; each node is its own card and gate):**

| Node | Content | Depends on | Gate |
| --- | --- | --- | --- |
| D0 | Offline inventory proof: every `writeFilmFacts`, `metadata_sync`, dictionary, chain and poster caller; reachability of the unverified paths | none | none (offline) |
| D1 | Offline migration + tests: receipt columns, CHECKs, immutability trigger, partial index; contract-check update; older-code compatibility test | D0 | none |
| D2 | Schema apply (L2 contract, ADR 0237 conventions) | D1 | owner |
| D3 | Writer: final-plan counts into `appliedTail`; settle writes `unmeasured`; reports and admin read | D1 | none (inert while the gate is off) |
| D4 | Activation of `measure_required` | D2, D3, proof that no old Worker is serving | owner |
| D5 | Creation signal trigger + wake tokens (inert until admitted) | D0 | owner for apply |
| D6 | Catch-up seeding (control row, exit proof) | D5 | owner |
| D7 | AIR-697 timeline acceptance for the three Film cases | D5, D6 | natural evidence |
| D8 | Parity and coverage evidence per retiring path | D6, D4 for EPG/C1 counts | evidence |
| D9 | Retire EPG metadata input, `metadata_sync`, mirrors, admission poster hydration, scopes, members, flags | D8, owner | owner per path |
| D10 | AIR-636 natural acceptance and disposition of EPG-specific criteria | D4, D9 | owner |

AIR-723 to AIR-729 stay in Freeze. Individual proposals for the owner: AIR-723 (offline proof) **retain, redesign** as D0 plus the D1 offline proof (no scratch, no epoch); AIR-724 (scratch feasibility) **retain only if D1 cannot prove the trigger and ALTER compatibility offline**; AIR-725 **redesign** as D1; AIR-726 **retain** as D2; AIR-727 (readers) **redesign** as the D3 admin read; AIR-728 (writer, driver, freeze) **redesign** as D3 without driver or group freeze; AIR-729 (epoch activation, natural evidence) **redesign** as D4 and D10. None is resumed by this record.

## Acceptance matrix

| Scenario | Expected |
| --- | --- |
| Film inserted by admission, no rated or discovery admission | creation signal, state row, enrichment, and a wake without the reconcile cron |
| Existing un-enriched Film added to the Watchlist | picked as `live` within the AIR-697 window, measured |
| Existing enriched Film added to the Watchlist | no new upstream work; priority only |
| EPG-only Film with no Watchlist | still enriched (INV-9), `live` by availability |
| Film whose TMDB id is absent versus lookup failed | typed states; failure never creates another Film |
| Documentary or concert Film | enriched, never excluded; policy affects priority only |
| Atomic write, mode active, counts null | writer test fails; DB gate rejects when `measure_required` |
| Pending or failed receipt with measurement columns | `CHECK` rejects |
| UPDATE of a measurement after `applied` | trigger rejects |
| Receipt-only settle | `unmeasured`/`receipt_only_settle`, counted in its own bucket |
| Provenance mode `off` | `unmeasured`/`mode_off`, distinct from measured zero |
| Unrelated receipt kinds (`mutateFilm`, merge) with gate set | unaffected |
| Old Worker after gate set | its applied UPDATE fails; activation precondition prevents it |
| Late effect after a frozen report | live total counts it once; `late_since_freeze` shows it |
| Owner correction after fill | `owner_route` value kept; counted from the owner command row |
| Two runs commit the same plan concurrently | revision CAS admits one; one measurement |
| Noop plan with refusals | observation counter labelled attempts with coverage; no receipt |

Cost, latency and fairness evidence required before D9: rows read and written per drain step and per catch-up page, drain latency percentiles for the three AIR-697 cases, and the background share (about 1 in 8) unchanged.

## Evidence

- **Original decision:** [AIR-769](https://trello.com/c/z96Skw6c), owner direction T recorded in the card comment linked above.
- **Implementation:** none.
- **Dated verification:** not recorded; static code reading of `main` `abd7855` on 2026-12-05. No production read was made.
- **Uncertainty:** production activity of `metadata_sync`, scope and flag states, the dictionary and chain `film_facts` metadata inputs, readers of `discovery_admission.poster` beyond those listed, whether `watchlist_film` writes reach `commit()`, and the ADR 0228 isolation internals were not verified.

## Follow-ups

- F1: owner choice on a priority or delay policy only if D7 shows the ten-minute target is missed.
- Individual retain, redesign or supersede decisions for AIR-723 to AIR-729 as proposed above.
- D0 to D10 as separate cards; migration numbers are assigned at their own apply gates.
- AIR-636 disposition of EPG-specific criteria after D9.

## Current and target diagrams

Current:

```mermaid
flowchart LR
  EPG[EPG commit] -->|film_facts metadata| W[writeFilmFacts]
  MS[metadata_sync] -->|film_metadata| W
  C1[Catalog Enrichment] -->|facts, credits| W
  OWN[owner_route] -->|owner commands| W
  SIG[film_rated_admission / discovery_admission triggers] -->|admitted signal| C1
  W --> FM[(film_metadata_field)]
  W --> R[(canonical_write_receipt applied)]
  PW[weekly poster retry] --> DA[(discovery_admission.poster)]
```

Target:

```mermaid
flowchart LR
  EPGA[EPG: availability and priority only] -.priority.-> C1[Catalog Enrichment]
  FI[film INSERT trigger] -->|admitted signal| C1
  WL[Watchlist add] -->|post-commit wake| C1
  C1 -->|facts, credits, poster| W[writeFilmFacts]
  OWN[owner_route] --> W
  W --> FM[(film_metadata_field)]
  W -->|final plan counts in the APPLIED UPDATE| R[(canonical_write_receipt measured)]
  R --> REP[SUM by origin, operation, run key, frozen in outcome]
```
