# AIR-896: X1 acceptance of the ordered discovery provider

Captured 16 Dec 2026 (UTC) on main `2111a49`. Level L0: repository code, the real migration chain through 0078 and a sqlite D1 stand-in. **No production read or write**, no Discovery, TMDB, Letterboxd, model or Enrichment call, no flag, Task, Access, lease, retry, schema change or migration number. Nothing here activates P11.

This completes the second half of X1 left open by [the 13 Dec evidence](air-896-x1-admission-read-2026-12-13.md) (point identity PASS, ordered discovery time GAP). The owner contract is delivered by [AIR-942](https://trello.com/c/CjZqaKOa) (`readDiscoveryOrder`, [ADR 0257](../../adr/0257-canonical-film-discovery-order.md)) and [AIR-944](https://trello.com/c/qAJYGRXv) (migration 0078, applied 15 Dec 2026). This card does not re-test the owner reader; AIR-942 owns that proof. It accepts the contract **from the consumer side**: can P5 use it as `admission.discovered_ms`.

## Disposition

**The ordered discovery contract is a usable, delivered owner contract (PASS), with one consumer constraint for the Predictions adoption.**

- PASS: the delivered order expression, used as the `discovered_ms` of the P5 admission relation on the real v78 schema, yields exactly the accepted order, reads only, calls nothing outside D1, and a missing schema ends the traversal `unknown`.
- CONSTRAINT: the bound only holds for the owner reader's two seeks. The P5 provider-shaped continuation `discovered_ms < ? OR (discovered_ms = ? AND film_id > ?)` over the same expression grows with the equal-key and zero classes. P5 composition and its adoption of the BINARY comparator belong to Predictions (P5/P11), not to the owner contract. This is a finding for that adoption, not a defect of AIR-942.
- NOT delivered by this contract, and not claimed here: `eligible`, `model_input_ready`, `input_available_ms` and the actual admission or need timestamp. They stay separate gates. Test constants for them are labelled.

X1 as a card is accepted on its own scope (point identity plus ordered provider). The Controller records the card disposition. P11 stays gated by X2 to X4 and by the Predictions adoption below.

## What was proved (test `tests/film-prediction-x1-ordered-provider.mjs`, core)

On `migrated(78)` with 600 seeded Films (proven live, a large equal-instant group, historical, a bare time, a digest alone, nothing, a live tuple that lacks only its generation; mixed-case ids):

| Claim | Result |
| --- | --- |
| The real `createSelectionPlanner`, with `admission` built from `DISCOVERY_ORDER_EXPR`, returns every Film in the independent oracle order | equal; `discoveredAt` DESC, then SQLite BINARY `film.id`; outcome `filled` |
| Zero class | unknown and absent tuples sort as 0, ordered by BINARY id; a positive raw time with an incomplete tuple is unknown and sorts as 0 |
| Mixed-case ids (`film:Z…`, `film:a…`) | BINARY order, which is not `localeCompare('en')`; Predictions adopts BINARY in its provider, cursor and parity scope (owner decision, ADR 0257) |
| Writes and external calls | none: every statement is a read; `fetch` is replaced by a thrower and is not called |
| Schema 77 (no columns) | outcome `unknown`, no ids, reason names `discovered_at_ms`; never an empty or exhausted admission |

`eligible` and `model_input_ready` are the constant 1 in the test provider; that is a stand-in, not an eligibility claim.

## Cost of the two continuations (test `tests/film-prediction-x1-ordered-provider-scale.mjs`, nightly)

SQLite VM steps, 100 rows per page, same seeded classes at 2,000 and 8,000 Films. "Two-seek" is the owner reader (same-key tail by id, then strictly older keys). "Provider-shaped" is the P5 continuation through a provider relation.

| Cursor position | Two-seek 2,000 / 8,000 | Provider-shaped 2,000 / 8,000 |
| --- | ---: | ---: |
| deep in the distinct-instant run | 622 / 622 | 1,021 / 1,021 |
| middle of the equal-instant group | 1,220 / 1,220 | 4,184 / 12,491 |
| 30 rows before the end of that group | 802 / 802 | 6,397 / 23,011 |
| middle of the zero class | 620 / 620 | 6,263 / 20,807 |
| 30 rows before the end of the zero class | 201 / 201 | 9,856 / 38,935 |

The plan of the provider-shaped statement is `SEARCH film USING INDEX film_discovery_order (<expr><?)`: the index is used for the range half only, and the equal-key half is filtered inside that range. Naming the index is not a bound. The same disjunction on the 13 Dec stand-in index showed the same growth; the delivered index does not change that, and the two-seek does.

## Residuals handed to the Predictions coordinator

1. **P5 adoption of the two-seek.** The admission-order driver of the Cold tier 3 partition in `src/film-prediction-selection.js` continues with the disjunction above. Before P11, the partition must continue the admission order with the two seeks (or an equivalent proven bound) and the BINARY tie-break. This is the P5/P11 composition scope; it is not changed here.
2. **Other admission columns.** `eligible`, `model_input_ready`, `input_available_ms` and the typed need timestamp need their own owner contracts (X2 and the Film readiness owners).
3. **Live availability.** 0078 is applied, but no producer writes the fact yet and no backfill ran (AIR-942 scope); on production every Film is in the zero class until that activation. Nothing here reads production.

## Reproduce

```bash
node tests/film-prediction-x1-ordered-provider.mjs
node tests/film-prediction-x1-ordered-provider-scale.mjs
```
