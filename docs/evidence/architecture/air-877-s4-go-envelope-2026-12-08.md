# AIR-877 S4 operational GO envelope (prepared, awaiting AIR-878 disposition)

Date: 2026-12-08 (offline preparation only — no production read, write, enable or backfill was performed or is authorized by this document). Card: [AIR-877](https://trello.com/c/2VbBwzmE). Procedure: the [S4 section of the localization reconciliation runbook](../../runbooks/film-localization-reconciliation.md#s4-index-backfill-operator-package-air-877-preparation-production-go-separate). Operator evidence: [AIR-877 S4 operator package](air-877-s4-operator-package-2026-12-07.md) including both HOLD addenda.

## State at preparation (2026-12-08)

- The operator package is merged and deployed: squash `11f3180b` (PR #1354), post-merge CI/CD 4/4 SUCCESS, Worker `0934560b-5c71-4a25-8367-ecba61c777b3` (Controller-recorded live state, 08.12.2026 11:44 Madrid). Merged source has `FILM_SEARCH_INDEX_MAINTENANCE=false` and the AIR-875/AIR-878/0069 streams preserved.
- [AIR-878](https://trello.com/c/4GJhyRxo) offline preparation is likewise merged (squash `f8ee2243`, PR #1355), but its W1 actual-D1 measurement has **not** run: it awaits the owner's scoped GO on the exact 10-statement W bundle (digest `be85241fec357dae4cc53712379c2d647a4349e38985f5823bceffa479c2c49e`, caps 2,000,000 rows_read/statement, 10,000,000 total, 5,000 ms/statement, 120,000 ms total; owner may lower). W2 (the mandatory shadow provider-path experiment) is a further separate authorization after W1 and is required before enable even with zero classification drift.
- Therefore the next production-affecting decisions, in order, are: (1) AIR-878 W1 GO → evidence; (2) W2 authorization and the mandatory shadow provider-path experiment — required before enable **even with zero classification drift**, per the accepted AIR-878 runbook, not conditional on W1 leaving the envelope open; (3) owner disposition of the complete readiness evidence (owner decision A: a material regression is raised with evidence and alternatives as soon as it is found, before enable; no redundant owner gate); (4) the maintenance-enable deploy below; (5) the bounded backfill GO below. Nothing in this envelope shortens that chain. The proposed GO parameters below are a draft pending the W1/W2 evidence: finalize them from those measurements and the actual approved execution scope, not from assumptions.

## Stage 1 — maintenance enable (separate reviewed PR/deploy; reader stays dark)

Specified from the gate's own exit text in `src/film-search-index-writer.js` (the constant is removed once every inventory writer is covered — true since AIR-808 closed the inventory — independently of backfill and reader activation). Recommended shape, for the enable PR's review to confirm:

1. `src/film-search-index-writer.js`: remove `FILM_SEARCH_INDEX_MAINTENANCE` and the offline test slot; `filmSearchIndexMaintenanceActive()` returns `true`. (Smaller alternative — flip the constant to `true` — leaves the slot unable to simulate dark in tests that toggle it, so the removal shape is recommended.)
2. `scripts/bundle-scope.mjs` + `build.mjs`: remove the `closeFilmSearchGate` transform and its call sites (the production bundle then carries plain `return true`).
3. Tests updated in the same PR: `tests/film-search-index-dark-gate.mjs` (constant/dark assertions and the bundled-gate section become active-baseline assertions; slot-free), the gate-closed sub-cases in `tests/film-localization-reconciler-index.mjs` (legacy-v1-eligible and absent-schema-dark become active semantics; absent-tables legacy behaviour is unchanged because the planner returns null), and any `FILM_SEARCH_INDEX_MAINTENANCE=false` literals elsewhere (grep-verified in the PR).
4. Docs in the same PR: the dark-gate sections of `docs/reference/domain/film-search.md` and the runbook's S4 prerequisites (enable marked done with its evidence link).
5. Verification before merge: writer-inventory test, build, and the full focused search/reconciler set green on the exact head; independent review. Deploy alone changes writer behaviour only: every inventory writer maintains the index in its own batch, the reader/route/consumers stay dark, no schema/flag/Task change.
6. Rollback of stage 1: redeploy the previous source (the removal is a code change; index rows written meanwhile stay and become stale-but-harmless while dark, and re-enable + page re-runs forward-correct). Code rollback is not data rollback.

## Stage 2 — bounded backfill GO (exact envelope proposed for approval)

Actor: Delivery Controller through the owner-only IPTV MCP identity (`film_search_backfill`). One controller drives the run at a time (single-caller contract); no Scheduled Task, queue or second caller.

| Parameter | Proposed exact value |
| --- | --- |
| `runId` | `air877-s4-backfill-1` (checkpoint prefix `film-search-backfill/air-877/air877-s4-backfill-1/` in the existing private bucket; a fresh GO may rename, never reuse a prior run's prefix) |
| Page size | Start `limit` 20 / `writeCap` 10 (reconciler defaults). Adjust only from reported `d1Queries`: if a page reports > 700, scale `limit` down proportionally (`limit × 700/queries`, floor 5); if pages report < 300 with no stops, may raise toward the 50/25 caps. The enforcing 1,000-query meter bounds every invocation regardless; page size is pacing, never a quota. |
| Pins | Per page from the latest `parity` (`pins.start`) or `status`/`apply_page` (flat `pins`) answer, mapped to the four `expected*` fields; refresh on every `pins_mismatch` at the same cursor. |
| Expected scale | Computed only after the baseline walk: pages ≈ baseline `examined` / chosen `limit` (plus write-cap repeats). No live Film count is asserted by this envelope. |
| Restore boundary | `restore` only per-Film from its applied intent at exact post-revision/post-images, same page pins; a moved Film refuses and is forward-corrected by a later page. No bulk restore. |

Call sequence (exact; stop rules and acceptance are the runbook's steps 1–4, summarized here only as the GO checklist):

1. `parity` baseline aggregate (three dimensions, identical pins). Orphans or partial schema: **stop**, no pages.
2. `apply_page` loop at the approved size, logging per page (examined, cursor, written/uncertain ids, moved/held/noop, stopped, pins, `d1Queries`). Moved stop → refresh pins, same cursor (prior intent must stand terminally settled first). Uncertain/budget-with-uncertain stop → `status`/`recover` pages, then `resume_intent` per resumable intent **at/after its `nextAttemptAt`** until every intent is settled; only then continue at the cursor.
3. Repeat {aggregate parity walk → apply loop for `index_stale` ranges} until the controller's aggregate proof is zero in all three dimensions (contiguous clean ranges, identical stable pins, complete from first keys; a single response's `zeroDifferences` is `false` on resumed calls by construction).
4. Receipt accounting walk (`status` to end of prefix): every intent `applied`/`restored` or definite `not_applied`; **no** unresolved/in-flight receipt, **no** failed durable settlement, **no** standing `unknown`. Parity never substitutes for this leg.
5. Dated acceptance evidence (template below), then owner acceptance. The card moves to `Верификация` only if acceptance still depends on a future natural observation; otherwise complete per the Trello conventions.

Evidence template (sanitized; no intent bodies, title values, R2 keys or secrets): GO reference and runId; enable deploy version; pins per walk; per-dimension ranges/counts; pages and summed `d1Queries`; written/uncertain/recovered/resumed counts; terminal-disposition accounting (applied/restored/not_applied split, abandoned receipts listed); stop conditions hit and dispositions; restore boundary exercised (count or explicitly none); wall-clock window (Madrid, UTC alongside); limitations (interrupted pages, unknown styles).

## Explicit non-goals of this envelope

No maintenance enable, backfill, reader/route activation, schema or flag change, Scheduled Task, or any production read/write is authorized by its preparation. AIR-878 phases R1/R2 remain after a populated index, on their own authorizations. Checkpoint objects are retained until acceptance and the restore window closes; cleanup is separately approved.
