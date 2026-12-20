# AIR-800 L0 preflight: Events publication split emptiness and flag absence (20 Dec 2026)

Read-only. No D1 apply, no Cloudflare settings write, no R2 delete, no C2 reverse. Captured for the AIR-800 L3 envelope; live values at apply are re-read, not copied from this page.

Work item: [AIR-800](https://trello.com/c/wX1q7kFa). Plan: [Events split retirement apply](../../runbooks/events-split-retirement-apply.md). Predecessor apply: [AIR-926 0084–0086](air-926-0084-0086-apply-2026-12-20.md).

## Scope

Authorized L0 reads of production D1 `iptv` (UUID `3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb`), Worker `iptv` deployments and settings, and R2 prefix `events/pub/`. The session did not run `--apply`, did not call a settings API that writes, and did not delete an object.

## Pins (20 Dec 2026)

Times below are Europe/Madrid.

| Fact | Value |
| --- | --- |
| `schema_contract.version` | 86 (one row, id 1) |
| `event_publication` COUNT | 0 |
| `sqlite_sequence` for `event_publication` | absent |
| `letterboxd_slot` rows / `pub_mode IS NOT NULL` | 112 / 0 |
| `canonical_producer_outcome` rows / `pub_mode IS NOT NULL` | 33 / 0 |
| `catalog_enrichment_tick` rows / `pub_mode IS NOT NULL` | 12,655 / 0 |
| 0057 objects (table, type index, three table triggers, three freeze triggers) | present |
| `event_authority` | `d1`, generation 1, `switched_at` 2026-12-20T11:44:26.425Z (12:44 Madrid) |
| Worker `iptv` settings `EVENTS_PUBLICATION` | absent (not in bindings) |
| R2 `events/pub/` | empty list |
| Serving Worker | AIR-799 `84ec8c01` at 100%, created 2026-12-20T18:14:08Z (19:14 Madrid) |

## Flag disposition

The Cloudflare binding is already gone. AIR-800 records that observation. The apply envelope does not include a settings mutation. `wrangler.jsonc` `keep_vars: true` would have left a leftover value in place across deploys; none was present.

## Probe holdpoint

The serving Worker at this capture is **not** the AIR-800 probe. Under AIR-799, a DROP of 0057 at version ≥ 57 would make `publicationSchemaVerdict` return `invalid` and fail-close Monitor / leftover publication readers. Apply of 0087 waits until the Worker that treats a complete post-57 absence as `absent` is at 100%.

## Empty family

The family is empty in the sense ADR 0240 decision 10 required for physical retirement: no publication index row, no AUTOINCREMENT high-water, every leftover `pub_mode` NULL, no `events/pub/` object. A later writer that inserts a publication row or a non-NULL `pub_mode` makes the numbered file refuse (`publication_family_not_empty` in the operator; the SQL guard inserts a forbidden `schema_contract` row).

## Limits

- Counts are a point-in-time L0. The apply re-reads them in the same session as `--apply`.
- R2 emptiness is a prefix list of `events/pub/`, not a byte inventory of `events/items/`.
- Worker settings absence is the Cloudflare settings payload for Worker `iptv`, not `feature_flags` MCP (the two should agree; MCP was not required for this pin).
- No Time Travel bookmark was taken; the bookmark belongs to the apply session after owner GO.
