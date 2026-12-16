# AIR-896: owner facts behind the P5 admission provider, inventory and handoff

Captured 16 Dec 2026 (UTC) on main `8b8c4e6` plus later commits, pinned to the migration prefix through 0083. Level L0: repository code and the real migrated sqlite stand-in (`tests/film-prediction-admission-facts-inventory.mjs`). **No production read or write**, no schema, no migration number, no activation. A later migration may add a fact without failing this probe; this page is then not evidence about it.

Scope: the residual of [AIR-896](https://trello.com/c/TxzSskSS) after the ordered discovery contract ([AIR-942](https://trello.com/c/CjZqaKOa), [PR #1664](https://github.com/vladimino/iptv-watchlist/pull/1664)) and the bounded P5 adoption ([PR #1675](https://github.com/vladimino/iptv-watchlist/pull/1675)): the `admission` provider columns `eligible` and the actual admission / need time. The product semantics are already decided in [ADR 0245](../../adr/0245-d1-native-predictions-film-id-ownership-computed-selection-and-retirement-of-the-queue-document.md) decision 4 and decision 3. This page changes none of those rules and substitutes no approximate value for a missing fact. `model_input_ready` and `input_available_ms` stay with X2.

## Disposition

A concrete provider can be composed today only for the structural parts of `eligible`. Two facts that ADR 0245 requires do not exist on `film.id` and have no owner contract: the documentary and concert policy class, and the actual admission time. They go to the Predictions coordinator for agreement with Admission. Until then the provider stays a stand-in, and the planner reports the missing facts as typed unknowns, never as zero.

## Inventory

| Needed by P5 | Rule | Existing fact on this prefix | Status |
| --- | --- | --- | --- |
| Admitted Film, identity proven, not unresolved or conflicting | ADR 0245 decision 4 | `film` row; `film_external_id (film_id, scheme, value, trusted, conflicting)`; typed states of AIR-775 | **Available**, indexed point reads (`SEARCH film_external_id ... (film_id=? AND scheme=?)`) |
| Not redirected | decision 4 | `film_redirect (from_id, to_film_id)` | **Available**, `SEARCH film_redirect ... (from_id=?)` |
| Not retired by TMDB | decision 4 | `tmdb_retirement_decision (film_id, kind, movie_id, ...)` with index `tmdb_retirement_decision_film` | **Available**, `SEARCH ... (film_id=?)` |
| Lid-only exclusion (no trusted TMDB claim), closed until its own gate | decision 4, ADR 0217 | a trusted, non-conflicting `tmdb` row of `film_external_id`; the typed `proven_absent` state has no enabled proof rule | **Available** as "no trusted TMDB claim"; the exit stays closed |
| Not documentary or concert | decision 4, ADR 0154 | **none on a Film**: no policy, documentary or concert column on any Film-keyed table; the class is evaluated in code from genres, title and overview (`src/discovery-authority.js`); a catalog row has only `state` in (`current`, `superseded`, `pending`) | **Missing** |
| Actual admission time (need for missing work) | decision 3 | **no admission or need column on `film`**; only per-route clocks in other tables: `film_lid_admission.admitted_at`, `film_rated_admission.verified_at`, `catalog_enrichment_member.admitted_at`; a Film can exist with none (tested) | **Missing** as one fact on `film.id` |
| Need time of a proven refresh | decision 3 | activation of the profile or contract, or the material field change time | X2 / P6, not this card; already a typed unknown in the planner |
| Retry exhausted | decision 4 | `film_prediction_retry` | Planner-owned, not the admission provider |

## What the missing facts block, and who consumes them

1. **Documentary and concert class on `film.id`.** Consumers: the `eligible` column of the P5 admission provider (so selection and `inspect`), the dormant computed diagnostics, and any Admin view of why a Film is not selected. Without a stored typed class a SQL provider would have to guess it from text, which is neither compute-first nor ADR 0154. Open for the owner contract: which domain owns the class, when it is evaluated (at admission or at a metadata change), its typed unknown and its behaviour on merge and retirement of a Film.
2. **Actual admission time on `film.id`.** Consumers: the age of waiting missing work (`ready_since`, `oldestAgeMs`, `unknownAge` in `diagnostics`), the P17d computed diagnostics and the starvation monitoring of ADR 0245. The planner already reports an unknown age and never substitutes the discovery order, `film_lid_admission.admitted_at` or another route clock; that stays. Open for the owner contract: which instant counts as the actual admission when a Film enters through several routes, its typed unknown for a Film admitted before the fact existed, and its behaviour on merge.

Neither is requested as a schema, a migration number or a design here. They are the facts the accepted ADR already names; their owner, shape and delivery card belong to Admission and are agreed through the Predictions coordinator.

## Reproduce

```bash
node tests/film-prediction-admission-facts-inventory.mjs
```
