# AIR-896: D1-native Predictions X1, indexed admission read

Captured 13 Dec 2026 (UTC) on main `1f2d6d30ae9f77e355affd3078eb8a50f8253152`. Level L0: repository code, the real migration chain and a sqlite 3.45.1 D1 stand-in. **No production read or write**, no Discovery, TMDB, Letterboxd, model or Enrichment call, no flag, Task, Access, lease, retry, schema change or migration number. Nothing here activates P11.

Scope: external gate X1 of [ADR 0245](../../adr/0245-d1-native-predictions-film-id-ownership-computed-selection-and-retirement-of-the-queue-document.md) section 16, against [ADR 0241](../../adr/0241-one-film-admission-commits-verified-identity-typed-external-id-state-and-evidence.md). The readers are the ones AIR-775, S3a ([AIR-823](https://trello.com/c/l7hwuwTM)) and S3c ([AIR-831](https://trello.com/c/v512Fexi)) already delivered. This card does not add an admission implementation.

## Disposition

**X1 stays open.** The ordinary one-Film identity read is a usable delivered contract (PASS). The ordered discovery time P5's admission provider needs is not (GAP). A point lookup is not an ordered traversal. The nullable indexed attribute sketched below is a measurement, not a schema decision and not a migration.

## Point identity (PASS)

`resolveFilmIdentity` in `src/film-aggregate-resolver.js` is the indexed read of one Film.

| Request | Result on the real schema |
| --- | --- |
| `film:tmdb:7`, `tmdb_7`, `lid7` | one survivor `film:tmdb:7` (`found`) |
| `film:old:7` redirected to that Film | `redirected`, chain `['film:old:7']` |
| no film row and no claim | `absent` |
| untrusted claim only | `unverified` / `untrusted_only` |
| a second claim of the same lid | `conflict` / `competing_owner` |
| non-superseded retirement of the movie id | `retired` / `tmdb_retired`; the lid of that Film stays `found` |
| redirect cycle | `cycle` / `redirect_cycle` |
| marker `held` | `unavailable` / `film_person_held` |
| generation moves between the gate and the snapshot | `unavailable` / `identity_moved` |
| statement budget below the gate | `unavailable` / `budget_exceeded` |
| `pairVeto: true` and no ledger row | still `found` (absence of a row is not a refusal) |

`readRefusalState`: `none_recorded` when the family is installed and empty, `invalid` for a malformed proposition, `recorded` with `current: false` and `validity: unproven` for one seeded `lookup_answer`. `provenAbsentOf` refuses every rule (`proven_absent_rule_not_enabled`). `readRelationProof` of a pair with no row is `unknown` / `no_eligible_proof`. `readClaimState` of a pair nobody holds does not return `verified` and inserts no Film.

One Film by TMDB id is **6 statements**, all `SELECT` or `WITH`. The snapshot plan has no base-table scan; it searches `film`, `film_external_id_by_scheme_value` and `tmdb_retirement_decision_movie`. The forward redirect uses the primary key of `film_redirect`; `WHERE to_film_id = ?` uses `film_redirect_by_target`. A `ratings_view` row for the same alias does not change the verdict, and none of the statements names a ratings table. The file's row counts are unchanged by the reads. `fetch` is installed to throw and is not called.

## Ordered discovery time (GAP)

The accepted tie-break (`src/enrichment.js`, the comparator of `buildPredictionQueue`) is `Date.parse(discoveredAt) || 0` descending, then `film.id` (`localeCompare` `'en'`). Invalid, missing and absent times are one zero class. The planner stores that already-coalesced integer as `discovered_ms`.

What the schema actually has:

- `film`, `discovery_admission`, `film_lid_admission` and `catalog_enrichment_member` have no discovery-time column. No index on those tables mentions one.
- `replaceCatalog` (`src/discovery-authority.js`) writes `discovery_admission.film_id` as the catalog key. A row stored as `tmdb_1` does not join to canonical `film:a`. The March time on that row is invisible to `film.id = discovery_admission.film_id`.
- `ORDER BY json_extract(payload_json,'$.discoveredAt') DESC, film_id` is `SCAN discovery_admission` plus `USE TEMP B-TREE FOR ORDER BY`. `LIMIT 100` leaves both. A string DESC ranks the token `not-a-time` ahead of the ISO times. Films with no discovery row are absent from the scan, not sorted as zero.
- `film_lid_admission.admitted_at` ranks the two Films with real times the other way (June before May). `catalog_enrichment_member.admitted_at` is a third clock; in this fixture it happened to rank those two Films the same way as discovery, which does not make the column the discovery fact.
- `WHERE discovered_ms < ?` on a nullable integer drops the NULL rows. `WHERE COALESCE(discovered_ms, 0) < ?` keeps them and orders the zero class by id. A plain nullable DESC index is not the accepted order.

`SELECT payload_json FROM discovery_admission WHERE film_id = ?` is a primary-key search of one row. It does not prove a keyset.

## What an index would cost (test database only)

Not shipped. After the assertions above, the test adds `fx_discovered_ms` to its own copy of `film` and creates `fx_air896_discovery_order` on `(COALESCE(fx_discovered_ms, 0) DESC, id)`. A fresh database from the migration chain does not have the column. SQLite 3.45.1, VM steps:

| Workload | 400 Films | 4,000 Films |
| --- | ---: | ---: |
| `ORDER BY json_extract(...)` | 4,010 | 40,010 |
| the same with `LIMIT 100` | 4,410 | 44,010 |
| order by the expression, no index, `LIMIT 100` | 3,679 | 32,839 |
| first page on the expression index | 608 | 608 |
| keyset continuation on that index | 821 | 821 |

The indexed page and the continuation do not grow with the catalog. The JSON sort does, tenfold from 400 to 4,000, and the limit does not remove it. The index plan names `fx_air896_discovery_order` and has no temp B-tree.

## Proposal for the Film/Discovery owner (not implemented)

One nullable integer keyed by canonical `film.id`, one row per Film, including Films discovery never admitted. The index expression is `COALESCE(discovered_at_ms, 0) DESC, id`. NULL is the typed unknown and sorts as 0; a stored 0 must not be reported as a real instant. The value is the preserved `discoveredAt` of the catalog document, attributed through verified identity. Which time a merged Film keeps is the existing identity rule, not a silent MIN. `admitted_at` is not a substitute. Write ownership, backfill and retirement belong to that owner. No migration number is reserved here. Eligibility and `model_input_ready` were not measured; they stay with their own gates.

## Limitations

Offline stand-in only. Production population of `discoveredAt`, and how many catalog keys fail to join a canonical `film.id`, was not read. The six-statement count is one trusted TMDB Film with no redirect; a longer redirect chain takes more rounds, still inside `IDENTITY_MAX_ROUNDS`. The VM-step proxy is sqlite 3.45.1, not a D1 production plan.

Documentation impact: [film-prediction-selection.md](../../reference/data/film-prediction-selection.md) (gap note), this page, the [evidence registry](../README.md) and the [prediction evidence index](README.md). No architecture or runbook change: the runtime flow is unchanged. No Mermaid change. UI QA: none.

[Registry](../README.md). No production write is authorized.
