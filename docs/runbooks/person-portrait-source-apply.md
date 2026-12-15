# Canonical Person portrait source, migration 0079: applied and accepted

**Status:** applied to production D1 `iptv` on 15 Dec 2026 at 12:35:22 UTC and independently accepted ([Controller PASS](https://trello.com/c/8cr7NpCI#comment-6b213508664a72cefb75c6ff)). The operator receipt and that readback are the [dated evidence](../evidence/d1-migration/air-898-0079-apply-2026-12-15.md). Predecessor was a complete version 78. A deploy did not apply it. Code rollback does not drop the table.

[`migrations/0079_person_portrait_source.sql`](../../migrations/0079_person_portrait_source.sql) guards a complete version 78, applies the staged carrier [`migrations/staged/person-portrait-source.sql`](../../migrations/staged/person-portrait-source.sql) (comments removed, DDL unchanged), and raises the version to 79. Empty STRICT `person_portrait_source`, index `person_portrait_source_by_person`, and six triggers. The guard also requires those eight names to be absent. No portrait row is written. No backfill. No Person Enrichment activation.

Pins: SHA-256 `8cf420d48cebee1bd02af85881a43fb8d7741174ea9676ccb71002042f1a8522`, git blob `62d53327a9a03102b7972410d19269958bcfa5db`. Manifest SHA-256 `74433a36e7e2cd3947a6602f390eaa0b48488d1d6d8e6d68b89ef48c5c35b361`. Reference SHA-256 `ef315fd02c3fea2d2ad07adedf031153c46e22e6c04e03e7edb59ee782be643a` (`scripts/d1-migration-window-v78-reference.json`).

The operator is the existing shared script, one window:

```bash
node scripts/d1-migration-window-production.mjs --status --target iptv --window v78
node scripts/d1-migration-window-production.mjs --apply --target iptv --window v78 --through 79 --start 78 --confirm apply --manifest-sha256 74433a36e7e2cd3947a6602f390eaa0b48488d1d6d8e6d68b89ef48c5c35b361 --operator-sha256 <operator digest printed by status>
```

Do not run `--apply` from this page. `--status` is the read that an authorized session may take before a separate apply GO. Target database name `iptv`, id `3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb`.

**Readback.** The DDL proof is `chain.verified` against the v78 reference. Film preservation is one `MAX(rowid)` and one `COUNT(*)` at that ceiling. It does not read discovery columns. A film inserted after the pin is outside the cohort. The Film/Person witness is the single `film_person_authority` row (`mode`, `cutover`, `generation`). The Person Enrichment witness is the count of `catalog_enrichment_scope` rows with `scope = 'person'` and `activated = 1` or `enabled = 1`; that count must be 0 before the batch, and a change of the marker or of that count is a failed invariant. `person_portrait_source` must be empty and all eight objects present. A version that stayed at 78 while any of those objects exists is `write_uncertain`, not `not_landed`. A rejected batch that leaves version 78 and the objects absent is `statement_failed`. A batch that lands the schema and then shows marker or scope drift is `landed_invariant_failed` and is not retried. There is no destructive rollback: the version never goes down. `rows_written` is the operator's write accounting when the transport reports it, and otherwise unknown. The readback does not prove Workflow instances, Scheduled Tasks or the deployed Worker version.

The operator readback found the table empty. The canonical reader reports the portrait absent, and merge/split have no portrait row to move. Person Enrichment stays off while the person scope row is absent.

Offline proof: `tests/d1-migration-window-v78.mjs` and `tests/person-portrait-source-candidate.mjs`. Writer and merge/split behaviour of the same DDL stays in `tests/person-portrait.mjs`.
