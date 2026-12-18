# AIR-896: owner facts behind the P5 admission provider, inventory and handoff

Captured 16 Dec 2026 (UTC) on main `8b8c4e6` plus later commits, pinned to the migration prefix through 0083. Level L0: repository code and the real migrated sqlite stand-in (`tests/film-prediction-admission-facts-inventory.mjs`). **No production read or write**, no schema, no migration number, no activation. A later migration may add a fact without failing this probe; this page is then not evidence about it.

Scope: the residual of [AIR-896](https://trello.com/c/TxzSskSS) after the ordered discovery contract ([AIR-942](https://trello.com/c/CjZqaKOa), [PR #1664](https://github.com/vladimino/iptv-watchlist/pull/1664)) and the bounded P5 adoption ([PR #1675](https://github.com/vladimino/iptv-watchlist/pull/1675)): the `admission` provider columns `eligible` and the actual admission / need time. The product semantics are already decided in [ADR 0245](../../adr/0245-d1-native-predictions-film-id-ownership-computed-selection-and-retirement-of-the-queue-document.md) decision 4 and decision 3. This page changes none of those rules and substitutes no approximate value for a missing fact. `model_input_ready` and `input_available_ms` stay with X2.

## Disposition

A concrete provider can be composed today only for the structural parts of `eligible`. Two facts that ADR 0245 requires are not demonstrated as dedicated facts on `film.id` by this schema-name probe: a stored documentary and concert policy class, and a total authoritative actual admission clock. They go to the Predictions coordinator for agreement with Admission. This probe does not show that no owner contract exists, and it is not X1 acceptance. Until then the provider stays a stand-in. Two different unknowns must not be mixed: an unknown age is already typed (`need_arose_ms` from the nullable need provider, reported as an unknown age, never as zero), whereas unknown eligibility is **not** a delivered typed provider: `inspect` returns `row.eligible===1` and readiness requires `eligible=1`, so the stand-in has no typed unknown-eligibility outcome yet.

## Inventory

| Needed by P5 | Rule | Existing fact on this prefix | Status |
| --- | --- | --- | --- |
| Admitted Film, identity proven, not unresolved or conflicting | ADR 0245 decision 4 | `film` row; `film_external_id (film_id, scheme, value, trusted, conflicting)`; typed states of AIR-775 | **Available**, indexed point reads (`SEARCH film_external_id ... (film_id=? AND scheme=?)`) |
| Not redirected | decision 4 | `film_redirect (from_id, to_film_id)` | **Available**, `SEARCH film_redirect ... (from_id=?)` |
| Not retired by TMDB | decision 4 | `tmdb_retirement_decision (film_id, kind, movie_id, ...)` with index `tmdb_retirement_decision_film` | **Available**, `SEARCH ... (film_id=?)` |
| Lid-only exclusion (no trusted TMDB claim), closed until its own gate | decision 4, ADR 0217 | a trusted, non-conflicting `tmdb` row of `film_external_id`; the typed `proven_absent` state has no enabled proof rule | **Available** as "no trusted TMDB claim"; the exit stays closed |
| Not documentary or concert | decision 4, ADR 0154 | **none on a Film**: no policy, documentary or concert column on any Film-keyed table; the class is evaluated in code from genres, title and overview (`src/discovery-authority.js`); a catalog row has only `state` in (`current`, `superseded`, `pending`) | **No dedicated column**; the policy already exists in code and a stored class is not proven necessary (compute-first), Admission decides |
| Actual admission time (need for missing work) | decision 3 | **no admission or need column on `film`**; only per-route clocks in other tables: `film_lid_admission.admitted_at`, `film_rated_admission.verified_at`, `catalog_enrichment_member.admitted_at`; a Film can exist with none of these (tested). The existing `canonical_write_receipt` (`operation`, `target_id`, `planned_revision`, `applied_revision`, `state`, `settled_at`; index `canonical_write_receipt_target`) may witness the instant of a Film mint (AIR-941 verified new Film admission receipts, revision 0 to 1); not examined here | **No total authoritative clock demonstrated**; open question for Admission, see below |
| Need time of a proven refresh | decision 3 | activation of the profile or contract, or the material field change time | X2 / P6, not this card; already a typed unknown in the planner |
| Retry exhausted | decision 4 | `film_prediction_retry` | Planner-owned, not the admission provider |

## What the missing facts block, and who consumes them

1. **Documentary and concert class on `film.id`.** Consumers: the `eligible` column of the P5 admission provider (so selection and `inspect`), the dormant computed diagnostics, and any Admin view of why a Film is not selected. The class is evaluated in code today, so a dedicated column is not proven necessary; the open question is whether the provider calls that evaluation, derives it from existing facts or needs a stored class. Open for Admission: which domain owns the class, when it is evaluated (at admission or at a metadata change), its typed unknown and its behaviour on merge and retirement of a Film.
2. **Actual admission time on `film.id`.** Consumers: the age of waiting missing work (`ready_since`, `oldestAgeMs`, `unknownAge` in `diagnostics`), the P17d computed diagnostics and the starvation monitoring of ADR 0245. The planner already reports an unknown age and never substitutes the discovery order, `film_lid_admission.admitted_at` or another route clock; that stays. Open for Admission: whether an actual mint receipt in `canonical_write_receipt` can witness the admission instant, how historical settlement or replay and merged or pre-receipt Films are distinguished, which instant counts as the actual admission when a Film enters through several routes, its typed unknown for a Film admitted before the fact existed, and its behaviour on merge.

Neither is requested as a schema, a migration number or a design here. They are the facts the accepted ADR already names; their owner, shape and delivery card belong to Admission and are agreed through the Predictions coordinator.

## Reproduce

```bash
node tests/film-prediction-admission-facts-inventory.mjs
```
