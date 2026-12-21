# Discovery replayed-mark schema, migration 0091: applied 21 Dec 2026 (AIR-976)

**Status:** the Product Owner assigned 0091 on 21 Dec 2026 ([assignment](https://github.com/vladimino/iptv-watchlist/pull/1790#issuecomment-7912193706)). **The file was applied once on 21 Dec 2026 at 14:05 UTC (v90 to v91). Do not re-apply.** See the [evidence](../evidence/d1-migration/air-976-0091-apply-2026-12-21.md). The rest of this page is the historical apply plan. This page authorizes no production write, no backfill, no EPG, Discovery or Predictions run, no lease reset, no flag, Task, Access or cutover. The present schema state is read live before any apply.

Work item: [AIR-976](https://trello.com/c/BNpy4TFL). Contract: [ADR 0267](../adr/0267-finds-keep-the-last-replayed-discovery-slots-until-the-pinned-run-replays.md), Accepted (option A); code delivered in [PR 1790](https://github.com/vladimino/iptv-watchlist/pull/1790). Predecessor: migration 0090 (`personal_import_chunk_candidates`), applied to production D1 and independently confirmed. The Controller re-reads the live predecessor in the same session as any apply.

## What the package is

[`0091_discovery_replayed_mark.sql`](../../migrations/0091_discovery_replayed_mark.sql) is the numbered admission of [`staged/discovery-replayed-mark.sql`](../../migrations/staged/discovery-replayed-mark.sql) (comments removed, byte for byte). It follows a complete version 90 and refuses anything else before the column is added: exact version 90 with one contract row, the `schema_contract_no_downgrade` trigger, the target table `published_epg_generation`, and the column absent. It adds one nullable `published_epg_generation.discovery_replayed_at TEXT` and raises the version to 91 in one atomic batch. It writes no mark, adds no index, CHECK or trigger, and backfills nothing.

**Risk class:** compatible additive (nullable column, no row rewrite, no behavior change by itself). **Expected write set:** the schema change of one table and the contract row; no data row. **Cost:** the table holds one row per published programme generation (a handful of rows); the batch is three statements and a catalog update; D1 `rows_written` is what D1 reports, or unknown, and is not billed `rows_written`. **Quiet window:** not needed (see the compatibility notes).

## Behavior change when the column exists

The code is already deployed and inert while the column is absent: the writer and the three readers probe `pragma_table_info('published_epg_generation')`. With the column present (no further deploy):

- the first real, complete Discovery replay lap that finishes under a lease for the **currently pinned** run writes its mark once (`discovery_replayed_at IS NULL` guard, pinned `d1`/`open` authority, certificate required, ADR 0175 unchanged);
- the first later pin whose predecessor is marked carries that predecessor's slots into Finds until the new run replays and is marked ([ADR 0267](../adr/0267-finds-keep-the-last-replayed-discovery-slots-until-the-pinned-run-replays.md)). A pin whose predecessor is not marked behaves as today and neither confirms nor refutes the result.

Discovery may therefore write the first mark right after the apply, without anyone forcing a run. That mark is product behavior, not an apply effect, and the readback below accepts it.

## Compatibility (old and new serving code, pre and post schema)

| Code | Schema v90 (column absent) | Schema v91 (column present) |
| --- | --- | --- |
| Worker before PR 1790 | works | works: no statement lists the column, the only writer of `published_epg_generation` inserts with an explicit column list (`src/published-epg.js`), no `SELECT *` reads it |
| Worker with PR 1790 (current `main`) | works as before (probe sees no column, single page-and-shows statement, no carry-over, no mark write) | carry-over and the mark are active as above |

Live writers: the EPG publisher inserts a generation row at the pin with an explicit column list; the new column defaults to NULL, which is the "not replayed" state. Discovery writes the mark only under its lease and fences. A statement in flight during the schema change can fail once with a schema-change error; every writer here is idempotent or retried by its own contract, and nothing is stopped artificially. If the pin boundary (EPG publish, shortly after 17:00 Madrid, with Discovery paused from 16:55 by ADR 0135) falls inside the apply, the apply is deferred past the certificate rather than raced. Offline proof of both columns states is in `tests/migration-0091-discovery-replayed-mark.mjs`, `tests/finds-carry-over.mjs` and `tests/finds-carry-over-replay.mjs`.

## Pins

| Item | Value |
| --- | --- |
| File | `migrations/0091_discovery_replayed_mark.sql` |
| SHA-256 | `cc954d009e3ccff8e9c3888f4331932f13488101a88f21af69b93a30888a3ba1` |
| git blob | `9f9a5d47d06f45b76f2a7ccc7cd9c420fc9596dd` |
| Staged carrier | `migrations/staged/discovery-replayed-mark.sql`, DDL line identical to the carrier of PR 1790 (previous blob `e2950624e76d45d211f82e9bf98599bd3bcf5305`, SHA-256 `5ab90e557697437f07e3b3c44166f15da7839773068c363314a96e18760da53f`; only the header comment changed to a numbered carrier) |
| Window | `--window v90` |
| Reference | `scripts/d1-migration-window-v90-reference.json` |
| Target | production D1 `iptv`, UUID `3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb` |

The pins above are of the PR head and must be verified against the merged bytes (`git hash-object`, `sha256sum`) before use. The operator SHA-256 and the manifest digest change with any operator or reference edit. Derive them at the exact GO checkout:

```
node -e "import('./scripts/d1-migration-window-production.mjs').then(o=>console.log('v90',o.v90ManifestSha256(),'operator',o.operatorSha256()))"
```

## Command (after a separate owner GO)

`--status` writes nothing. `--apply` is not authorized until the owner GO names the checkout, the digests and the exact start and through versions.

```
node scripts/d1-migration-window-production.mjs --target iptv --window v90 --status
node scripts/d1-migration-window-production.mjs --target iptv --window v90 --apply --through 91 --start 90 --confirm apply --manifest-sha256 <v90 manifest digest> --operator-sha256 <operator digest>
```

One atomic batch. No retry, restore or downgrade. A wrong predecessor, a partial schema (the column already there) or a repeat is refused before any write.

## Readback plan

1. **Before (live, same session as the apply):** schema version 90, one contract row, verified v90 chain, `discovery_replayed_at` absent from `published_epg_generation`, generation row count and EPG authority (`d1`, `open`, pinned run, certificate) recorded as facts. Check that no EPG publish or Discovery certificate step is in flight at that moment.
2. **After:** version 91, one contract row, verified chain, column present (name `discovery_replayed_at`, type TEXT, nullable), generation row count not lower than before (a new generation from the publisher is legitimate), no index, CHECK or trigger changed. The number of marked rows is read and recorded; zero is expected at the apply, and a natural Discovery mark after it is accepted. The operator writes no mark.
3. **Independent confirmation (Controller, separate session):** the same readback from a second read path; then dated evidence and the registry entry. The card moves to verification only after this confirmation and the owner GO.
4. A lost response, transport error or unreadable readback is never read as not landed. The operator makes no second batch.

## Stop and recovery

Stop and report, without repeating blindly, when: the live version is not 90, the chain is not verified, the column is already present, the target is not the production `iptv` database, a manifest or operator digest differs, or a readback is partial or ambiguous. Then read the actual schema and decide. A code rollback leaves the column and every mark in place. Dropping the column, lowering the version, restoring the database or writing a correcting row is a separate owner decision with its own plan; nothing here authorizes it.

## After the apply (acceptance, not part of the apply)

Wait for a real complete Discovery replay under a lease and the mark of the current generation. Check the first natural pin whose predecessor is marked: Finds keep suitable shows until the new run replays, the new run wins every shared address, watched and Watchlist Films stay excluded, and after the replay only the new run is read. A pin without a marked predecessor is recorded separately. Evidence is dated and indexed; no forced EPG, Discovery or Predictions run, no lease reset, no backfill.

Offline proof: `tests/migration-0091-discovery-replayed-mark.mjs`, `tests/d1-migration-window-v90.mjs`, `tests/finds-carry-over.mjs`, `tests/finds-carry-over-replay.mjs`, `scripts/air-976-carry-over-measure.mjs`.
