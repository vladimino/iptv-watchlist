# EPG live-claim index, migration 0081: applied (AIR-946)

**Status:** applied once to production D1 `iptv` on 15 Dec 2026 at 19:12:17 UTC. The receipt is [0081 apply](../evidence/d1-migration/air-946-0081-apply-2026-12-15.md). The owner assigned **0081** on 15 Dec 2026. The L3 GO is [AIR-946](https://trello.com/c/HMHo39uc#comment-6b219064357144171ef50b93). Predecessor was a complete version 80. There is no separate apply card. This page remains the apply plan. A deploy did not apply it. Code rollback does not drop the index. No repeat apply is authorized.

The carrier stays [`migrations/staged/published-epg-stage-live-claim.sql`](../../migrations/staged/published-epg-stage-live-claim.sql). [`migrations/0081_published_epg_stage_live_claim.sql`](../../migrations/0081_published_epg_stage_live_claim.sql) admits it: the guard requires complete version 80, the no-downgrade trigger, `published_epg_stage.state`, `published_epg_stage.claim_expires_at`, and no object named `published_epg_stage_live_claim`; then the staged `CREATE INDEX` byte for byte; then the contract becomes 81.

The shared operator is `scripts/d1-migration-window-production.mjs`, window `--window v80` (reference `scripts/d1-migration-window-v80-reference.json`). `--status` writes nothing. `--apply` is one batch. Target database name `iptv`, id `3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb`.

Numbering evidence used for this admission, not a full preflight: one read-only observation at 16:02:45 UTC (17:02:45 Madrid) on 15 Dec 2026 saw schema 80, the 0080 index, `published_epg_stage` with both columns, the downgrade trigger, this index absent, 538 stage rows and zero rows in the partial predicate. Three SELECTs, `rows_read` 1,549, `rows_written` 0. Re-read the live predecessor immediately before any apply. Do not reuse this observation as the apply preflight.

## Readback

1. Bookmark with the operator's existing hook immediately before the batch. The before image is schema version 80, this index absent, `COUNT(*)` of `published_epg_stage`, and the film-cohort and authority marker the shared operator already reads. The stage count is not billed `rows_written`. Do not export stage rows.
2. Immediate readback: version 81, `sqlite_master.sql` equal to the staged `CREATE INDEX`, and the chain fingerprint. That is structural landing, and it is kept even when an acceptance probe fails. The success receipt names the fresh pre-batch image as `beforeImage`, separate from `after`. `EXPLAIN QUERY PLAN` must be a `SEARCH` of `published_epg_stage` on `published_epg_stage_live_claim` with the `claim_expires_at` range, including a covering index. `SCAN USING INDEX` is not that seek. A missing seek, an unreadable plan, a stage-count difference, or a marker or cohort probe failure is committed and not accepted. The receipt keeps the structural facts. An unreadable schema, contract or chain is `write_uncertain`. A verified version 80 with the index absent is not landed. Before the batch, an unreadable required fact refuses the apply. No retry, no restore, no downgrade.
3. A later readback must not require `state` or `claim_expires_at` to still match. The publisher renews claims and moves `loading` to `validated` and `validated` to `published`. Those are ordinary writes after the apply.

## Command

`--status` writes nothing. `--apply` waits for a separate owner GO that names the digests below.

```
node scripts/d1-migration-window-production.mjs --target iptv --window v80 --apply --through 81 --start 80 --confirm apply --manifest-sha256 <v80 manifest digest> --operator-sha256 <operator digest>
```

The manifest digest is `v80ManifestSha256()` (the pinned 0081 blob and SHA-256, plus the v80 reference digest). The operator digest is the SHA-256 of `scripts/d1-migration-window-production.mjs`. Recompute both on the exact delivered HEAD.

Offline proof: `tests/d1-migration-window-v80.mjs` and `tests/published-epg-stage-live-claim.mjs`. The 2,000-stage VM steps stay the nightly scenario in `tests/catalog-enrichment-drain.mjs`.
