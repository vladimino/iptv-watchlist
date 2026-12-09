# AIR-841: relational Personal control and import state (ADR 0246 node I5b), offline

Date: 7 Dec 2026 (UTC). Scope: L0 offline. No production read or write, no schema apply, no upstream call, no flag, Task or marker change.

## Method

Every test builds a scratch SQLite database from the real active migration chain (`migrations/NNNN_*.sql`) plus the two staged Personal schemas in order (`migrations/staged/personal-facts-relational.sql`, then `migrations/staged/personal-control-relational.sql`), wrapped by the D1 stand-in (batch is one transaction; statements need bound parameters). Concurrent losers are modelled with the stand-in's `onBatch` hook (a bumper that moves the archive revision between the read and the batch) and with second reservations against the same file; there is no separate-connection proof and none is claimed. The Diary classifier and backoffs are loaded unchanged from `src/letterboxd-diary-identity.js`; the operation-history fixtures are real `canonical_write_receipt` rows (inserted `pending`, transitioned to `applied`, so the chain's own triggers govern them).

## Scenario matrix and where it is proven

| Area | Test |
| --- | --- |
| Inert state: control schema absent (route `doc`/`schema_absent`, typed refusals, absent-document reader defaults); C held; generation mismatch | `tests/personal-control.mjs` A |
| Diary reservation: exclusive holder, concurrent loser `in_flight`, lost-response `already_reserved`, expiry takeover, `reservationGuardStatement` batch refusal after release | B |
| Charging classes with the retained formulae: transport streak/backoff, `gone`/`definite` charges at 12h/24h/48h caps, `not_now` no charge, settled close; lost-response settle replay charges once; cap of 6 writes nothing further | B |
| Entry-changed on takeover and after an owner action; owner requeue/dismiss rules (live reservation `check_in_flight`, stale revision, reset semantics, audit fields) | B |
| Backlog: queue/keep, move into the identity table preserving queue time and attempts, overlap triggers both ways, retained caps 200 / 2 000 as row counts | B |
| Due-entries window (indexed predicate behaviour) | B |
| Rated registration idempotence and archive `revision` ordering; charge-and-terminal atomicity at the budget of 6 (a refused terminal leaves no stale charge); already-terminal | C |
| Terminal disposition under the operation-history fingerprint `{count, applied}` over `canonical_write_receipt`: applied, replay `already`, already-terminal, moved history refused whole (no state, rev or compat-generation change), unresolved receipt refused, stale revision | C |
| Documents-manifest gate on the terminal batch (missing manifest refused, complete manifest admits) | C, D |
| Receipt budget: a concurrent archive-revision bumper forces every write attempt to lose; the loop stops at the retained 5 D1 write attempts with `write_contention` and no state change | C |
| Documents-manifest: canonical sorted keys and inventory digest, replay, conflict, bad key shapes, incomplete manifest, count/digest tampering fail closed | D |
| Chunk: intent before effects, intent replay and `chunk_conflict`; seal refused while items are planned; a real I1 fact write lands **before** the per-item application is recorded (the two units stay separate); item replay and `chunk_item_conflict`; conflict item terminal; seal refused on a moved history (no receipt, no compat bump), sealed on the matching fingerprint with trigger-asserted counts; replay and post-seal writes answered from committed state; receipt immutability trigger | E |
| Executor retained transitions: retired `cloudflare` entry refused, close opens a switch at epoch+1, unverified drain recorded and refused, verified completion at the same epoch, stale revision | F |
| Run lease: start replay and epoch fence, one live step (`busy`), owner replay, takeover after expiry, lease-lost write refusal, release, finish, unknown-close with isolation; epoch fences on acquire/write | F |
| Orchestration budget: consecutive/total counters via the shared policy, unknown code refused before any write, progress resets only consecutive, quarantine at the consecutive cap, owner clear empties the budget | F |
| Compat generation bump on committed control writes only (refusals leave it unchanged) | B, C, E |
| Dormancy: the real build bundle holds none of the Stage C tokens, no source file imports the module, the chain and `schema_version` are untouched, the staged SQL adds only `personal_*` objects and names no existing authority table | G |

## Limits

Offline stand-in, not a D1 run: D1 limits are those recorded in the schema contract, not measured here. Cross-connection concurrency, D1 batch byte/parameter limits at production cohort sizes and any production cardinalities are not proven. The schema apply (G1), the Stage C activation (G3) and retirement (G5) are separate owner-gated operations; AIR-840 (I5a) owns the guard shapes in the new fact batch builder and the legacy slice fences, and S6 coordination happens at activation. No production acceptance is claimed from these fixtures.

## Full-suite status

Focused proof on this tree: `tests/personal-control.mjs`, `tests/canonical-receipts.mjs` (the dormancy importer scan), `tests/personal-facts-writer.mjs`, `tests/personal-facts-reader.mjs`, `tests/personal-reassignment.mjs`, the documentation-governance, timeless-documentation and test-classification meta tests, and `npm run build` pass. The full-suite result for the exact PR head is recorded on the pull request; exact-head CI (the three core shards plus build) is the authority for delivery.

## Review addendum (7 Dec 2026, first review HOLD on PR #1361 head `f1943357`)

Six blocking remarks dispositioned; the measured record above stands, the dispositions are:

- **P1.1 (post-flip fallback / unpinned guards):** `controlRoute` answers `doc` only before any flip is recorded; a recorded flip that is held or generation-mismatched is `unavailable`, never `doc`. `readExecutor`/`readOrchestration` are authority reads under the same rule (absent-document defaults only pre-flip or schema-absent; a moved recorded marker is a typed refusal). `reservationGuardStatement` now carries the Stage C open-generation assertion alongside the holder check. Every writer pins the marker snapshot it was admitted under across retries (`marker_generation_moved`).
- **P1.2 (terminal bypass / replay):** a candidate terminal disposition now **requires** its operation-history assertion and the validated documents-manifest pin (known schema, completeness, count and inventory digest, asserted in the batch); an owned attempt, when named, is asserted live in the same batch and excluded from the fingerprint terms. Replay answers `already` only on an exact field-for-field reproduction; a same-state replay with different film/proof/intended identity is `already_terminal`. The CAS replan loop is no longer described as the canonical receipt protocol's attempt accounting.
- **P1.3 (chunk proof):** the module derives the normalized items and their hash itself (retained shape/order), pins each item's planned facts and digest, and compares origin + content on every replay including sealed chunks. An application stands only on the retained observations of the planned facts read back from fact/floor state (new/replaces current-or-greater, unchanged effective, older behind effective); the seal refuses applied items whose stored fact rows are not exactly the planned relational facts (`items_unproven`). A watchlist-only item records an explicit outcome with no fact rows.
- **P1.4 (run singleton):** one running run at a time (`run_active`), no start while the executor is switching (`mode_fence`, epoch **and** mode in the guard), expired steps refused on write/release/finish (`lease_lost`, deadline re-read per attempt), unknown close refused while the lease is live. Empty-patch release separator bug fixed.
- **P1.5 (retry budgets):** rated charging mirrors the retained caller: transport stops park uncharged (checkpoint evidence on the archive head), only `admitting` rows charge on source-review answers, and a cap answer without terminal reason/history/manifest is refused with the counter unchanged. Diary admission refuses capped and settled entries as fresh work (owner requeue reopens settled entries); no reservation can strand at the cap.
- **P1.6 (batch envelope):** candidate registration and manifest publication are single set-based statements over one JSON input; accepted sizes (1 000 candidates, 2 000 manifest keys) are fixture-proven inside the envelope by statement counting, never split into independently committed pieces.

## Re-review addendum (7 Dec 2026, second review HOLD on `94335d29`)

Residual parts of P1.1–P1.5 dispositioned (P1.6 already closed):

- **Residual P1.1:** `readExecutor`/`readOrchestration` now read marker + row in one batch (batch-count fixture), so a hold/generation change mid-read cannot return rows from a no-longer-admitted authority.
- **Residual P1.2:** history and owned-attempt scopes are bound to the candidate's retained admission operation key (`admission:lid:<code>` under `rated_admission_retention`); wrong-candidate and wrong-origin assertions are typed refusals. The owned-attempt deadline is asserted at database execution time (`strftime('now')` in the guard), with a delayed-expiry fixture (attempt expires between read and batch → refused, row unchanged).
- **Residual P1.3:** an application must name the Film the pinned item's trusted claims actually name (`film_unbound`/`film_conflict`/`film_mismatch` refusals; the bound `film_id` is retained on the item row); the seal requires the validated manifest always and, for every inferred/admit item, its own history assertion under its retained admission key (`applicable_guard_missing`). The `historyAssertions.map(historyStatement)` index bug is fixed (explicit unary callback) and covered by a two-independent-keys seal.
- **Residual P1.4:** acquiring a lease on a run whose previous step lease has expired is refused (`run_stale`) and routed to the existing unknown-close + restart path; ordinary release-then-reacquire fixtures retained separately.
- **Residual P1.5:** a capped backlog row refuses fresh reserve in place (queue position and record preserved); owner requeue reopens it.


## Re-review addendum III (7 Dec 2026, narrow re-review HOLD on `530c0541`, residual P1.3 only)

- **Conflict target preserved:** a conflict record now stores the planner-resolved TMDB target Film (`plan.id`) instead of NULL, so the seal re-classifies against that target — never the opposing holder. The legitimate-conflict fixture (lid on another Film) now seals end to end with `conflict_count=1` under its manifest/history guard.
- **Link-only inferred distinguished:** admission evidence is demanded only when `admit` is actually planned. An inferred item without `admit` proves its relational link instead — trusted TMDB claim bound to the named Film plus the `lb-<lid>` lineage row naming the same Film — at record and re-verified at seal (`link_missing`/`link_evidence_missing`); watchlist-only link-only items take the same proof with no fact rows. No trusted LID claim is required for inferred paths.
- **Held/redirect via the retained planner:** classification now calls `planAdmissionD1` itself (lid-only validation, target resolution with held/redirect semantics) instead of a parallel rows classifier; `held`/`redirect` outcomes refuse recording, and at seal the stored verdict must still classify exactly so against a fresh plan and the preserved target, so a changed verdict cannot authorize the seal. Fixtures cover held (competing claim), redirect (film_redirect row), and seal-time verdict evidence deletion.


## Re-review addendum III (7 Dec 2026, narrow re-review HOLD on `530c0541`, residual P1.3 only)

- **Conflict target preserved:** a conflict record now stores the planner-resolved TMDB target Film (`plan.id`) instead of NULL, so the seal re-classifies against that target — never the opposing holder. The legitimate-conflict fixture (lid on another Film) now seals end to end with `conflict_count=1` under its manifest/history guard.
- **Link-only inferred distinguished:** admission evidence is demanded only when `admit` is actually planned. An inferred item without `admit` proves its relational link instead — trusted TMDB claim bound to the named Film plus the `lb-<lid>` lineage row naming the same Film — at record and re-verified at seal (`link_missing`/`link_evidence_missing`); watchlist-only link-only items take the same proof with no fact rows. No trusted LID claim is required for inferred paths.
- **Held/redirect via the retained planner:** classification now calls `planAdmissionD1` itself (lid-only validation, target resolution with held/redirect semantics) instead of a parallel rows classifier; `held`/`redirect` outcomes refuse recording, and at seal the stored verdict must still classify exactly so against a fresh plan and the preserved target, so a changed verdict cannot authorize the seal. Fixtures cover held (competing claim), redirect (film_redirect row), and seal-time verdict evidence deletion.

## Re-review addendum IV (7 Dec 2026, narrow re-review HOLD on `af6f174f`, commit-time part of P1.3 only)

- **Commit-time identity pins:** the verdict/link evidence classified in JS is now re-asserted inside the terminal batch itself through `personal_guard` set-based predicates — TMDB claim stability (no competing/untrusted claim beside the target owner), no redirect of the target, pair/other-code/conflict rated-admission row pins, and the lineage pin for link-only items. The same pins ride the per-item record batch. A competing claim or redirect committed between the seal read and the receipt batch aborts the batch whole and the transact re-read refuses (`verdict_evidence_missing`); deleting the lineage row in that window refuses `link_evidence_missing`. Both interleavings are fixture-proven with the LID history and marker unchanged and no receipt committed.

## Re-review addendum II (7 Dec 2026, narrow re-review HOLD on `b5552956`, residual P1.3 only)

- **Residual P1.3 (admission/link verdict proof):** a trusted TMDB claim alone no longer suffices for an inferred/admit item. The record now requires the caller's claimed verdict (`admitted`/`present`/`other_code`/`conflict`) and classifies it against the retained admission authority rows (`film_rated_admission` by TMDB/source code/Film, `film_lid_admission`, unresolved receipts for the item's retained admission operation key): `pair` admits `admitted`/`present` (new admission read back from `film_rated_admission`, already-present likewise), `other_code` only the other-code verdict, `conflict` evidence only a conflict record, an absent admission refuses (`admission_missing`), an unresolved attempt refuses (`admission_unsettled`). The verdict is retained on the item row (`verdict` column, replay must match) and re-classified at seal time against current evidence (`verdict_missing`/`verdict_evidence_missing`); watchlist-only inferred items take the same verdict + Film binding with no fact rows. Fixtures cover the reviewer's counterexample (pre-existing TMDB Film, no admission row → refused; admission row inserted → `admitted` records), positive `present`, legitimate `other_code`, legitimate `conflict`, unsettled, and seal-time evidence deletion.

## Re-review addendum V (8 Dec 2026, narrow re-review HOLD on `28ee8167`, positive owner-claim pin only)

- **Positive owner-claim pin:** the TMDB claim guard previously excluded only a foreign or untrusted row, so deleting the single observed trusted owner claim between read and batch left the guard at 1 (reproduced in isolated SQLite by the reviewer). Record and seal now additionally assert, through the existing `personal_guard` statements, that an owner claim observed at read time still exists (`scheme='tmdb'`, same value, same Film, `trusted=1`, `conflicting=0`). A zero-claim target observed at read (legitimate conflict/default target) stays unpinned, so no positive claim is demanded indiscriminately. At seal the observed set is derived from the same read as the verdict (`tmdbClaims`) and passed as one JSON bind.
- **Film-bound admission pins:** the pair (`admitted`/`present`) and `other_code` rated-admission row pins at record and seal now bind to the same target Film, not merely TMDB/source code.
- **Regression:** one symmetric interleaving fixture deletes the sole trusted claim between the seal read and the receipt batch on the existing link-only shape; the receipt is absent, lineage and marker/history unchanged (`link_evidence_missing` after the re-read). The fixture fails with the new guard disabled. No new schema, store or framework; no production operation.
