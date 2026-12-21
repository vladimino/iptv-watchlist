# Events publication split retirement, migration 0087: applied 20 Dec 2026 (AIR-800)

**Update 20 Dec 2026:** 0087 applied to production D1 `iptv` as `--window v86` ([evidence](../evidence/d1-migration/air-800-0087-apply-2026-12-20.md)); [independent Controller acceptance PASS](https://trello.com/c/wX1q7kFa#comment-6b282ca0a382ac725a72b8b7) at 20:30 Madrid. Schema v87, 0057 objects gone, Events marker unchanged. No repeat apply is authorized. The status text that follows describes the preparation and is kept as history. **Status:** numbered package in the repository. **Not applied.** Number 0087 assigned by the Product Owner on 20 Dec 2026 ([assignment](https://github.com/vladimino/iptv-watchlist/pull/1786#issuecomment-7892334703)). Assignment is not an apply GO. A merge and a deploy apply nothing. This page authorizes no production write, no Cloudflare flag mutation, no R2 delete and no C2 reverse.

Executor: the responsible stream's Executor, after a separate owner apply GO that names this envelope. Controller: independently verifies the live predecessor and the apply readback. Work item: [AIR-800](https://trello.com/c/wX1q7kFa). Predecessor: migration 0086, applied and accepted 20 Dec 2026 ([evidence](../evidence/d1-migration/air-926-0084-0086-apply-2026-12-20.md)). Probe deploy of this package at 100% is a hard apply holdpoint.

## What the package is

[`0087_event_publication_split_retirement.sql`](../../migrations/0087_event_publication_split_retirement.sql) is a forward-only DROP of the retired 0057 Events publication split ([ADR 0240](../adr/0240-events-are-d1-owned-relational-facts.md) decision 10). It follows a complete version 86 and refuses anything else before an object is dropped.

It drops, in one atomic batch:

1. the three `pub_mode` freeze triggers
2. the `pub_mode` column on `letterboxd_slot`, `canonical_producer_outcome` and `catalog_enrichment_tick`
3. table `event_publication` (the type index and the three table triggers go with it)
4. the `schema_contract` bump 86 → 87

It does **not** touch AIR-801 Canonical Producer transport ack columns (`state`, `attempts`, `next_attempt_at`, `delivered_at`), Event rows, the Events authority marker, R2 `events/pub/` or `events/items/`, or any Cloudflare setting.

`src/event-publication.js` `publicationSchemaVerdict` treats a complete post-57 absence (zero reserved 0057 objects, three carriers present, no `pub_mode` column) as `absent`, not `invalid`. That probe **must** be the serving Worker at 100% before this file is applied. Applying the DROP under the previous probe fail-closes Monitor and leftover publication readers.

## Pins

| Item | Value |
| --- | --- |
| File | `migrations/0087_event_publication_split_retirement.sql` |
| SHA-256 | `16b8759f41bf345ce1aec06e6a31bfe10fee893cc8107c5fb64ec0b8b416fdbd` |
| git blob | `04fb128e8b05d31a05af10949ae873e9ae081b2c` |
| Window | `--window v86`, reference `scripts/d1-migration-window-v86-reference.json` (`buildV86Reference()` from the real chain 0001..0087 on scratch SQLite) |
| Target | production D1 `iptv`, UUID `3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb` |
| Risk | Elevated / High: `DROP TABLE` plus three `ALTER TABLE DROP COLUMN` (the Catalog Enrichment tick table held 12,655 rows at the 20 Dec 2026 L0) |

The operator SHA-256 and the v86 manifest digest change with any operator or reference edit. Derive them at the exact GO checkout:

```
node -e "import('./scripts/d1-migration-window-production.mjs').then(o=>console.log('manifest',o.v86ManifestSha256(),'operator',o.operatorSha256(),'reference',o.v86ReferenceSha256()))"
```

## Flag disposition

`EVENTS_PUBLICATION` is already **absent** from Worker `iptv` settings (L0, 20 Dec 2026; [preflight](../evidence/d1-migration/air-800-split-retirement-preflight-2026-12-20.md)). `wrangler.jsonc` has `keep_vars: true`. This package **does not** create, edit or delete a Cloudflare variable. A leftover value, if one reappears, remains ignored by AIR-799 code. Do not run a dashboard or API flag write as part of this apply.

## Empty family proof (re-check at apply, not from this page)

The numbered file and the operator both refuse a non-empty family before any DROP:

- `event_publication` row count = 0 and no `sqlite_sequence` row for that name
- `pub_mode IS NOT NULL` count = 0 on each of the three carriers
- the eight expected 0057 objects present, no extra `sqlite_master` object that names `event_publication`

Dated L0 (20 Dec 2026, Europe/Madrid): table empty, sequence absent, `pub_mode` NULL on 112 Letterboxd slots, 33 Canonical Producer outcomes and 12,655 Catalog Enrichment ticks, R2 `events/pub/` list empty. Those counts are historical. The apply re-reads them live.

## Compatibility and holdpoint

| Serving code | Schema 86 | Schema 87 |
| --- | --- | --- |
| Pre-AIR-800 probe (`version ≥ 57` without 0057 objects → `invalid`) | `active` | fail-closed `event_publication_schema_invalid` |
| This package's probe (complete DROP → `absent`) | `active` | `absent` (inert) |
| Event GET and ordinary writers (`event_authority` `d1`) | D1 `event_record` | unchanged |
| AIR-801 outcome drain | transport ack columns + leftover `pub_mode` | transport ack columns only |

**Apply only after this PR's Worker is at 100%.** The L0 of 20 Dec 2026 still served AIR-799 (`84ec8c01`) at 100%. That is not this package.

## Command (after owner GO)

`--status` writes nothing. `--apply` is not authorized until the owner GO names the checkout, the two digests, `--through 87 --start 86`, and the serving SHA at 100%.

```
node scripts/d1-migration-window-production.mjs --target iptv --window v86 --status
node scripts/d1-migration-window-production.mjs --target iptv --window v86 --apply --through 87 --start 86 --confirm apply --manifest-sha256 <v86 manifest digest> --operator-sha256 <operator digest>
```

One atomic batch. No retry, restore or downgrade. A non-empty family is `publication_family_not_empty` and writes nothing.

## Readback plan

1. **Before (live, same session as the apply):** schema version 86, one contract row, verified v86 chain, eight 0057 objects present, `pub_mode` on all three carriers, family empty (zero publication rows, no sequence row, every `pub_mode` NULL), Events marker unchanged from the preflight (`d1`, generation 1, `switched_at` pinned), serving Worker of this package at 100%.
2. **After:** version 87, no 0057 object, no `pub_mode` column, carrier row counts identical, Events marker identical, AIR-801 ack columns present, publication probe `absent`.
3. A lost response, transport error or unreadable readback is never read as not landed. The operator makes no second batch. `write_uncertain` or `landed_invariant_failed` stops the stream.

## Rollback

There is no downgrade file. Version never goes down. A code rollback does **not** restore `event_publication` or `pub_mode`. Recovery of the objects is D1 Time Travel of the whole database under a **separate** owner GO, using the bookmark taken immediately before the batch. Do not Time Travel as part of this envelope.

## Out of scope (not this GO)

- Cloudflare `EVENTS_PUBLICATION` create/edit/delete
- R2 `events/pub/` or `events/items/` delete
- C2 reverse or Events marker change
- AIR-801 transport-ack DROP
- any other numbered migration

## Offline proof

```
node tests/migration-0087-event-publication-split-retirement.mjs
node tests/d1-migration-window-v86.mjs
```
