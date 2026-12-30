# TMDB credits re-read for Persons without a name (AIR-1194)

Operator: [`scripts/person-credit-names-rearm-production.mjs`](../../scripts/person-credit-names-rearm-production.mjs). Contract: [Catalog Enrichment, source names](../reference/domain/catalog-enrichment.md).

**Dormant.** Merging authorizes nothing. `--apply` and `--withdraw` need the owner's operation-specific GO; `--dry-run` is SELECT-only and makes no TMDB request. No flag, Task, migration or scheduler is involved: the deployed drain consumes the signal.

## Why and what happens

TMDB Persons created before PR #1934 (22 Dec 2026) have no stored name. Their settled chunk rows hold two-element expected items (no names), and no TMDB response is stored, so a fresh TMDB request is needed.

One `enrichment_signal` row per selected Film: `kind=source_changed`, `source=tmdb`, `part=credits`, `cause_ref=air_1194_credit_names`, digest `sha256(cause:filmId)`. The drain reopens that Film's `credits`/`tmdb` rows only (`refresh_epoch`+1, the persisted expected set dropped; the Film row's `plan_epoch`+1 and `nameLink` memo cleared), fetches one TMDB movie detail, and runs one Person unit for each existing Person of the answer that lacks a name (fill-only aliases). Missing credits of the answer are added, as on any credits pass. Where the Film also stores Letterboxd credits (`linkFilms` in the report), the same step asks the Letterboxd page for the name link.

## Selection

Included: a Film with a trusted TMDB movie id, settled `credits`/`tmdb` rows, no Letterboxd credits row in use and at least one `person:tmdb_*` credit whose Person has no alias. Typed exclusions: `no_nameless_person`, `redirected`, `already_armed`, `signal_pending`, `no_tmdb_anchor`, `identity_disagreement`, `held`, `unfinished`, `letterboxd_credit_source`, `other_namespace`, `no_enabled_scope`. The run stops unless the control is `active`, and `--apply` stops while the TMDB cooldown is open.

## Commands

```sh
node scripts/person-credit-names-rearm-production.mjs --target iptv --dry-run > dry-run.json
sha256sum scripts/person-credit-names-rearm-production.mjs
node scripts/person-credit-names-rearm-production.mjs --target iptv --apply --confirm apply --at <ISO UTC> --operator-sha256 <sha> --limit <1..1000> [--films id,id | --after <next>]
node scripts/person-credit-names-rearm-production.mjs --target iptv --withdraw --confirm withdraw --operator-sha256 <sha>
```

Environment: `D1_BACKFILL_ACCOUNT_ID`, `D1_BACKFILL_API_TOKEN` (behind a proxy add `NODE_USE_ENV_PROXY=1`). The report carries the D1 Time Travel bookmark taken before a write. The dry run reads one statement per 200 Films; do not run it while D1 reports overload.

## Volume and pace (estimate of 26 Dec 2026, not a measurement of this operation)

- **Basis.** 137,746 unmerged TMDB Persons without a name (AIR-1194 census). Keyed samples of about 90 of them give about 0.12 Films per Person, so about **17,000 Films** (rough range 10,000–25,000), one TMDB request each, and about 138,000 Person units.
- **Throughput.** `catalog_enrichment_tick` on 26 Dec 2026, 15:17–16:00 UTC: about 1,700 committed units an hour, all work together, each run ending on the statement budget. The whole drain given to this backlog would need about 80 hours; with ordinary work sharing it, expect roughly **one to two weeks**.
- **Order.** No priority is changed, core-less Films and addressed Watchlist and Diary work stay ahead. A reopened row keeps its old `due_since`, so it is served **before newer credits and translation work of its class**. `MAX_OUTSTANDING` (1,000 unfinished armed Films, about five hours of the drain) bounds that wait; arm a canary of 100 first and measure.

## Second pass for stale credits (AIR-1287)

[ADR 0323](../adr/0323-tmdb-film-credits-follow-the-source.md) removes the TMDB credits a fresh TMDB list no longer names, but only when a Film's credits are read again. `--cause air_1287_stale_credits` arms a listed Film once more, including one the AIR-1194 cause already armed.

- **`--films` is required** (dry run and apply): there is no catalog-wide selection. `--limit` is still required for `--apply`.
- **Same inbox row, its own digest** `sha256(air_1287_stale_credits:filmId)`. `outstandingBefore` and `--withdraw` count and close this cause only.
- **Guards** are the ones above, except that a nameless Person is not required.
- **Why it fetches again.** Consuming the signal reopens the `credits`/`tmdb` rows and drops their persisted expected set, so there is no plan to resume from D1: the step requests the TMDB movie, then removes what the complete answer no longer lists. A failed, unreadable or empty answer removes nothing (ADR 0323).
- **Once per cause.** A later `--apply` of either cause skips the Film as `already_armed`.

```sh
node scripts/person-credit-names-rearm-production.mjs --target iptv --dry-run --cause air_1287_stale_credits --films id,id
node scripts/person-credit-names-rearm-production.mjs --target iptv --apply --confirm apply --at <ISO UTC> --operator-sha256 <sha> --limit <1..1000> --cause air_1287_stale_credits --films id,id
node scripts/person-credit-names-rearm-production.mjs --target iptv --withdraw --confirm withdraw --operator-sha256 <sha> --cause air_1287_stale_credits
```

Readback: `outstandingBefore` of the dry run falls to 0 when the drain has finished; then count the stale credits of the listed Films with the same authorized read that produced the list. A removed credit does not come back by a code rollback.

## Readback, stop, undo

- Waiting Films: `outstandingBefore` of a dry run. Result: a later dry run; `eligible` and `totals.nameless` (Film–Person pairs) fall.
- After a stop (`write_uncertain`, `readback_mismatch`, `outstanding_ceiling`, `tmdb_cooldown`), rerun the same apply **without** `--after`: armed Films are skipped.
- A Film is armed once per cause. A Person TMDB gives no name for, or no longer lists on the Film, stays without a name and does not re-arm it.
- `--withdraw` closes the signals not yet consumed and frees their digest. A consumed signal is not undone: its rows settle by themselves. Written names are not reverted by a code rollback.
