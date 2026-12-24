# AIR-816: Admin and Monitor read the canonical poster coverage (ADR 0244 node D8a)

**Date:** 2026-12-22 (UTC). **Card:** [AIR-816](https://trello.com/c/xuJ72JqK). **Decision record:** [ADR 0244](../../adr/0244-universal-film-enrichment-lifecycle-and-receipt-measured-provenance-accounting.md) (Accepted, D8a). Follows the [live poster switch](air-816-d8a-live-poster-switch-2026-12-21.md).
**Kind:** code cutover of three readers, proven offline. Base `main` `f47cf2c`. Real migration chain on scratch sqlite, synthetic Films. No production read or write, no migration, flag, Task, writer retirement or R2 delete.

## What this slice delivers

| Consumer | Before | After |
| --- | --- | --- |
| `GET /api/admin/posters` and its page | Discovery records without a poster, split by the R2 negative index; manual run | `canonicalPosterCoverage` from D1; read-only page |
| `GET /api/admin/health` | generation catalogue copy, programme document posters, weekly checkpoint, Monitor markers | the same coverage; per-film posters by trusted Letterboxd id from `film_metadata` |
| Monitor `catalog_posters` | weekly checkpoint state | the same coverage; one issue, `catalog_posters_unreadable` |

Each canonical Film is in exactly one class: with a poster, awaiting its core metadata, no poster at the source, or unproved. Every number is `null` when any fact is unreadable. Classes and reasons: [admin reference](../../reference/api/admin.md#the-classes).

## Offline proof

- `tests/canonical-poster-read.mjs`: on the real chain, eleven Films over every class (poster present, no metadata row, core `due` and `deferred_repair`, not registered, typed absence, finished without a proved absence, an `http` value, identity disagreement, `needs_attention`, only Wikidata due) and a redirect source that is not counted; each failing statement makes the whole coverage unknown; no binding, a marker that is absent, held or moved during the read; the database file is byte-identical after the read.
- `tests/admin-posters-api.mjs`, `tests/admin-posters-page.mjs`, `tests/admin-health-api.mjs`, `tests/data-health.mjs`, `tests/catalog-poster-monitor.mjs`: unknown is never shown as zero, no R2 poster object is read, nothing is written, and the retired checkpoint issues close without a recovery message.
- Cost on a synthetic catalogue of 16 000 Films with 900 gaps: 9 SELECT statements, about 37 KB of answers and 32 to 43 ms in local sqlite. This is not a D1 measurement. The aggregate scans `film` once with two primary-key lookups per Film; the detail is read only for the gaps.

## Findings

1. **Readiness and the display predicate stay two rules.** `usableCoreField('poster')` accepts any non-blank string by the text of ADR 0218. Changing it needs an amendment of that record, so this slice does not. A stored value that is not `https://` is counted as `unproved` / `value_not_displayable` and is therefore visible.
2. **The Finds fallback in `src/worker.js` (`catalogPosters`, `posterFor`) is not dead code.** A slot without a proved Film, and an answer below the open marker, still take their poster from it. It is left in place.
3. **The Monitor no longer alerts on the weekly writer.** The writer fills `discovery_admission.poster`, which no proven Film shows. The footer row «Постеры» and the Events Log still report it.

## Still gated

Retirement of the weekly writer, the maintenance route and the footer row; the fate of the remembered negatives and their 90-day rule; the outbox disposition under ADR 0240; any R2 delete.
