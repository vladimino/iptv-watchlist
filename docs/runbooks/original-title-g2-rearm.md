# Original title re-read from TMDB for settled Films (AIR-933 G2 residual, AIR-1101)

Operator: [`scripts/original-title-g2-rearm-production.mjs`](../../scripts/original-title-g2-rearm-production.mjs). Selection rule: the [AIR-933 evidence, Residual population](../evidence/catalog-enrichment/air-933-g2-original-title-tmdb-core-2026-12-12.md#residual-population-not-closed-by-this-card). Contract: [Catalog Enrichment](../reference/domain/catalog-enrichment.md).

**Run once, 24–25 Dec 2026.** The residual is closed: see the [after-run readback](../evidence/catalog-enrichment/air-1101-g2-residual-after-run-2026-12-31.md). The operator stays dormant; merging authorizes nothing. `--apply` and `--withdraw` need the owner's operation-specific GO; `--dry-run` is SELECT-only and makes no TMDB request. No flag, Task, migration or scheduler is involved: the deployed drain consumes the signal.

## What it writes and what happens next

One `enrichment_signal` row per selected Film: `kind=source_changed`, `source=tmdb`, `part=core`, `cause_ref=air_1101_g2_residual`, digest `sha256(cause:filmId)`. The drain reopens that Film's `core`/`tmdb` row only (`refresh_epoch`+1; the Film row's `plan_epoch`+1 and its `nameLink` memo cleared), fetches one TMDB movie detail and passes `original_title` to the fenced Film writer with `titleSource=tmdb`. Credits, localization and the other core source are not reopened. It is an ordinary core refresh, so other core fields of the same answer can also be filled or replaced under the provenance mode in force.

## Selection

Included: a Film with a terminal (`complete`, `complete_with_gaps`) `core`/`tmdb` row whose original title is not attested by a value-bound `titleSource=tmdb`. Typed exclusions in the report: `already_attested`, `owner_kept`, `reviewed_kept`, `higher_ranked_carrier`, `no_tmdb_anchor`, `core_tmdb_inapplicable` (redirected), `tmdb_has_no_original` (the post-AIR-933 read already recorded `missing`), `already_armed`, `signal_pending`, `held`, `identity_disagreement`, `metadata_locked`, `no_enabled_scope`. The run stops unless the control is `active`.

## Commands

```sh
node scripts/original-title-g2-rearm-production.mjs --target iptv --dry-run > dry-run.json
sha256sum scripts/original-title-g2-rearm-production.mjs
node scripts/original-title-g2-rearm-production.mjs --target iptv --apply --confirm apply --at <ISO UTC> --operator-sha256 <sha> --limit <1..8000> [--films id,id | --after <next>]
node scripts/original-title-g2-rearm-production.mjs --target iptv --withdraw --confirm withdraw --operator-sha256 <sha>
```

Environment: `D1_BACKFILL_ACCOUNT_ID`, `D1_BACKFILL_API_TOKEN` (behind a proxy add `NODE_USE_ENV_PROXY=1`). The report carries the D1 Time Travel bookmark taken before a write.

## Order, pace and cost

- **It goes ahead of other Film work.** A Film whose only core source is TMDB (the large majority) counts as "lacking core" while its row is due: it is picked before credits and localization backlog, which keeps about one committed unit in eight. The row keeps its old `due_since`, so it is also ahead of newly arrived Films waiting for first core. Watchlist occurrences, recent Watchlist adds and Diary Films stay ahead. **Arm in batches** (a canary of 200, then up to 2,000) to bound that delay.
- **Signals first.** The drain consumes pending signals (50 per iteration) before it picks Films; a large batch spends the first minutes on that.
- **Duration was not measured.** The 24 Dec 2026 canary was slow while the [ADR 0291](../adr/0291-notification-center-reconciles-one-notification-per-film-episode.md) front queue was long (AIR-1101 card), so do not rely on the ordering above while that queue has work. Measure a canary before estimating another run.
- **Cost.** One TMDB request and a few dozen D1 statements per Film; no paid-plan allowance is near.

## Readback, stop, undo

- Waiting Films: `outstandingBefore` of a dry run (pending signal, or a `core`/`tmdb` row not yet settled).
- Result: a later dry run. `eligible` falls; what remains is explained by the typed exclusions and by Films still `due`/`deferred_repair`/`needs_attention` (they are not terminal, so they are not in `totals.terminal`).
- After a stop (`write_uncertain`, `readback_mismatch` or any other), rerun the same apply **without** `--after`: a rerun skips what is already armed. In a stopped report `next` points at the last confirmed Film.
- A rerun is idempotent: a Film is not armed twice while its signal still carries this operator's digest.
- `--withdraw` closes the signals not yet consumed and frees their digest. A consumed signal is not undone: its row settles by itself. Written titles are not reverted by a code rollback. Pausing Catalog Enrichment stops all of its work.
