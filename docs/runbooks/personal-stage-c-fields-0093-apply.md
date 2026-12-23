# Personal Stage C row fields, migration 0093: numbered 22 Dec 2026, not applied (AIR-1007)

**Status:** the Product Owner assigned 0093 on 22 Dec 2026. This page is the apply plan only. **The file is not applied.** Assignment, merge and deploy are not an apply GO. A deploy does not apply it. This page authorizes no production write, Stage flip, import or producer run. Present schema state is read live before any later apply.

Contract: [ADR 0246](../adr/0246-personal-facts-are-d1-native-relational-facts-by-film-id.md), Accepted. Predecessor: [0092](person-search-index-backfill.md#step-1-schema-apply-owner-go-apply-the-numbered-migration), which must be applied and accepted first.

## Package

[`0093_personal_stage_c_fields.sql`](../../migrations/0093_personal_stage_c_fields.sql) is [`staged/personal-stage-c-fields.sql`](../../migrations/staged/personal-stage-c-fields.sql) (comments removed, byte for byte) inside the version guard and version step. It adds eight nullable columns to `personal_rated_candidate` and five to `personal_diary_identity`, each with a CHECK, and raises the version to 93. It writes no other row. It refuses any version other than 92, a missing table or no-downgrade trigger, and any of the thirteen columns already present.

| Item | Value |
| --- | --- |
| File SHA-256 | `236abccf26a6c94456616878bc4f9995053f54b9ee91052e348949aceb5f3c66` |
| File git blob | `bb528f97f67f48a68e9278f6ca8304d4f45ed9b1` |
| Carrier SHA-256 | `96125f3bcf5f667f3c1b746bbfb9c41a9de15b912f7ee79a57db7a597af42e50` |
| Carrier git blob | `a377afe90eca8d21ed7ce22acf9f8cffc0645d22` |
| Window | `--window v92`, reference `scripts/d1-migration-window-v92-reference.json` |
| Target | production D1 `iptv`, UUID `3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb` |

The operator SHA-256 and the manifest digest change with any operator or reference edit. Derive them at the exact GO checkout:

```
node -e "import('./scripts/d1-migration-window-production.mjs').then(o=>console.log('v92',o.v92ManifestSha256(),'operator',o.operatorSha256()))"
```

## Command (after a separate owner GO)

`--status` writes nothing. `--apply` needs a GO that names the checkout, both digests and the versions.

```
node scripts/d1-migration-window-production.mjs --target iptv --window v92 --status
node scripts/d1-migration-window-production.mjs --target iptv --window v92 --apply --through 93 --start 92 --confirm apply --manifest-sha256 <v92 manifest digest> --operator-sha256 <operator digest>
```

One atomic batch. No retry, restore or downgrade. A partial predecessor is `partial_schema` or `predecessor_unverified` and writes nothing.

## Compatibility

| Code | Schema v92 (columns absent) | Schema v93 (columns present) |
| --- | --- | --- |
| Current Worker | reads and writes the rows without the fields; a candidate carries no `code`, so the queue selection of the rated-archive identity step starts nothing. An explicit `code` in that request still reaches a stored row and can write `needs_review` / `same_title_year`: do not send one before the apply | every field round-trips; once Stage C is open the identity step can start a candidate |

The apply is therefore a behavior change when Stage C is open, not only a schema change: but nothing starts by itself. The only caller is the owner's `POST /api/admin/letterboxd-archive/identity-step`, one row per call, with `accepted:true`, an admission route that is not `closed` and Stage C open (a stored checkpoint stop also needs `resume`). `pending` and `admitting` rows can then fetch, admit and write rating and watched facts; on the `d1` route `verified` rows whose `enrichment_json` is not `done` are marked done, and source-cap `needs_review` rows (`source_unavailable`, 6 or more attempts) can return to `pending`. Existing rows have no `source_retry_at`, so no earlier delay holds them. Read the live Stage C marker and the candidate counts (`SELECT archive_sha256,state,reason,COUNT(*) FROM personal_rated_candidate GROUP BY 1,2,3`, plus the number of `verified` rows whose `enrichment_json` is not `done`) before the apply; check for unexpected `same_title_year` rows and report them with the GO request. Values for `sourceRetryAt`, `reasons`, evidence obligations and admission envelopes are not reconstructed for rows written before the apply.

## Cost

Thirteen `ADD COLUMN` statements with CHECKs and the contract row. No index, backfill or quiet window. SQLite checks existing rows against an added CHECK, so the apply reads both tables; their size is read before the apply.

## Readback

1. **Before:** `--status` shows version 92, one contract row, a verified chain, `facts.family.columns` 0, decision `apply`. Record the row counts of both tables and `SELECT state,generation,flip_generation FROM personal_stage WHERE stage='C'`.
2. **After:** version 93, verified chain, `columns` 13, no candidate row lost. Diary identity rows are deleted when they resolve, so their count is recorded and not judged. New fields may already be filled by the Worker.
3. A lost response or unreadable readback is never read as not landed. The operator makes no second batch.

## Stop and recovery

Stop on a live version other than 92, an unverified chain, any of the columns present, a digest mismatch or an ambiguous readback. A code rollback does not drop a column; the version does not go back.

Offline proof: `tests/migration-0093-personal-stage-c-fields.mjs`, `tests/d1-migration-window-v92.mjs`, `tests/letterboxd-rated-stage-c.mjs`.
