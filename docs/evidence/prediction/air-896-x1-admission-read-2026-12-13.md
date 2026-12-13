# AIR-896: D1-native Predictions X1, indexed admission read

Captured 13 Dec 2026 (UTC) on main `1f2d6d30ae9f77e355affd3078eb8a50f8253152`. Level L0: repository code, the real migration chain and a sqlite 3.45.1 D1 stand-in. **No production read or write**, no Discovery, TMDB, Letterboxd, model or Enrichment call, no flag, Task, Access, lease, retry, schema change or migration number. Nothing here activates P11.

Scope: external gate X1 of [ADR 0245](../../adr/0245-d1-native-predictions-film-id-ownership-computed-selection-and-retirement-of-the-queue-document.md) section 16, against [ADR 0241](../../adr/0241-one-film-admission-commits-verified-identity-typed-external-id-state-and-evidence.md). The readers are the ones AIR-775, S3a ([AIR-823](https://trello.com/c/l7hwuwTM)) and S3c ([AIR-831](https://trello.com/c/v512Fexi)) already delivered. This card does not add an admission implementation.

## Disposition

**X1 stays open.** The ordinary one-Film identity read is a usable delivered contract (PASS). The ordered discovery time P5's admission provider needs is not (GAP). A point lookup is not an ordered traversal. The cost probe below does not certify an index, a seek, or a schema. No migration number is reserved.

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

## Ordered discovery time (GAP), pinned to migration 0073

The accepted tie-break (`src/enrichment.js`, the comparator of `buildPredictionQueue`) is `Date.parse(discoveredAt) || 0` descending, then `film.id` (`localeCompare` `'en'`). Invalid, missing and absent times are one zero class. The planner stores that already-coalesced integer as `discovered_ms`. P5 continues with `(discovered_ms < ? OR (discovered_ms = ? AND film_id > ?))` (`src/film-prediction-selection.js`).

The absence claim is historical. It is checked on the migration prefix that ends at `0073_personal_facts_g1_candidate.sql`, digest `71e078b247cd0ec9c2b66a27922cb29ba44b8425d71e97d48b333ebc7f774cc1`, and not on the moving full chain. A later migration may add a column or an index without failing this probe, and this probe does not then become evidence that the new access path is bounded. The point-identity section above keeps running on the full chain.

On that prefix:

- `film`, `discovery_admission`, `film_lid_admission` and `catalog_enrichment_member` have no discovery-time column. No index on those tables mentions one.
- `replaceCatalog` (`src/discovery-authority.js`) writes `discovery_admission.film_id` as the catalog key. A row stored as `tmdb_1` does not join to canonical `film:a`. The March time on that row is invisible to `film.id = discovery_admission.film_id`.
- `ORDER BY json_extract(payload_json,'$.discoveredAt') DESC, film_id` is `SCAN discovery_admission` plus `USE TEMP B-TREE FOR ORDER BY`. `LIMIT 100` leaves both. A string DESC ranks the token `not-a-time` ahead of the ISO times. Films with no discovery row are absent from the scan, not sorted as zero.
- `film_lid_admission.admitted_at` ranks the two Films with real times the other way (June before May). `catalog_enrichment_member.admitted_at` is a third clock; in this fixture it happened to rank those two Films the same way as discovery, which does not make the column the discovery fact.
- `WHERE discovered_ms < ?` on a nullable integer drops the NULL rows. `WHERE COALESCE(discovered_ms, 0) < ?` keeps them and orders the zero class by id. A plain nullable DESC index is not the accepted order.

`SELECT payload_json FROM discovery_admission WHERE film_id = ?` is a primary-key search of one row. It does not prove a keyset.

## What a test-only index actually does (not a migration, not a certified seek)

On a copy of the pinned database the probe adds `fx_discovered_ms` and `fx_sort_ms` and two indexes that the prefix does not have. The fixture is 60% distinct timestamps, 20% one shared timestamp, 20% the zero class (NULL and stored 0 interleaved). Both the expression disjunction and the same predicate through a provider CTE (`discovered_ms` already coalesced, which is the shape P5 binds) reproduce the accepted order with no gap and no duplicate at 400 and at 4,000 Films. SQLite 3.45.1, VM steps:

| Workload | 400 Films | 4,000 Films | Plan at 4,000 |
| --- | ---: | ---: | --- |
| `ORDER BY json_extract(...)` | 4,010 | 40,010 | scan plus temp B-tree; `LIMIT` keeps both |
| the same with `LIMIT 100` | 4,410 | 44,010 | same |
| first page, `ORDER BY COALESCE(...) DESC, id LIMIT 100` | 608 | 608 | `SCAN film USING INDEX fx_air896_discovery_order` |
| disjunction, early unique page (offset 99) | 921 | 921 | `SEARCH ... (<expr><?)` |
| disjunction, middle of the unique region | 921 | 921 | same |
| disjunction, 40 rows into the shared timestamp | 1,437 | 1,681 | same |
| disjunction, last row before the zero class | 1,453 | 8,112 | same |
| disjunction, 30 rows before the end of the zero class | 849 | 7,329 | same |
| strict `<` only, at that same pre-zero cursor, `LIMIT 100` | 491 | 610 | `SEARCH ... (<expr><?)` |
| `expr = ? AND id > ?` inside the shared timestamp, `LIMIT 100` | 481 | 7,144 | `SEARCH ... (<expr>=? AND id>?)` and `USE TEMP B-TREE FOR ORDER BY` |
| same disjunction on a bare `fx_sort_ms DESC, id` index, pre-zero cursor | 1,212 | 7,111 | `SEARCH ... (fx_sort_ms<?)` |
| same bare index, near the end of the zero class | 739 | 6,499 | same |
| provider CTE plus the P5 disjunction, pre-zero cursor | 1,533 | 8,212 | `SEARCH ... (<expr><?)` |

The first page names the index and does not grow, and it is a scan, not a seek. The unique-timestamp disjunction also stays flat on this engine. The page that enters the zero class, and the page near the end of that class, grow with the class. A bare non-null sort key does the same under the same disjunction. The strict `<` range with `LIMIT` stays flat; splitting the predicate therefore does not by itself bound the equal-key half, which sorts the remaining tail. An early page is not a measurement of the continuation.

An independent probe of a planner-shaped disjunction on SQLite 3.46.1 (review of this PR, not re-run here) reported `SCAN film USING INDEX` and a near-tail page growing from 2,513 to 25,111 steps. The plan operator is not stable across these two engines, and neither operator is a bound. This page certifies the order and the growth, not an index.

## Request for the Film/Discovery owner (not a decision of this PR)

No schema, no migration number, no ADR. The ordered provider is still that owner's fact. What this evidence asks them to decide, separately from eligibility and from `model_input_ready`:

- **One coalesced order value per canonical `film.id`**, including a Film discovery never admitted. The value is `Date.parse(discoveredAt) || 0` of the preserved catalog instant, attributed through verified identity. NULL and a missing document are the typed unknown and sort as 0; a stored 0 must not be reported as a real instant.
- **Producer.** `catalogFilmFromDetail` (`src/discovery.js`) sets `discoveredAt` once (`old?.discoveredAt || now`). A rediscovery keeps the first instant. `replaceCatalog` (`src/discovery-authority.js`) stores that document as `discovery_admission.payload_json` under the catalog key, often `tmdb_<n>`, not `film.id`. The conflict update replaces the payload and can keep a stored poster. Rows left pending are then superseded. Nothing in that write is a column on `film.id`.
- **Merge.** `mergeFilms` (`src/canonical-mutations.js`) inserts `film_redirect` and moves external ids, credits, `film_lid_admission.film_id` and `catalog_enrichment_member` (`INSERT OR IGNORE`, so an existing survivor row wins). It does not read or write `discoveredAt` or `discovery_admission`. Which preserved catalog time follows the survivor is undecided. A silent MIN is not that decision.
- **Retirement.** A Film that already has `tmdb_retirement_decision` is refused by merge. Superseding a catalog row does not delete the Film and does not define the order. Whether a retired Film stays in the order is eligibility, which this probe did not measure.
- **Not this clock.** `film_lid_admission.admitted_at` moves with the proof row and is the lid-admission time. `catalog_enrichment_member.admitted_at` is enrichment membership. P5's `need_arose_ms` is the actual admission or need time used for age. The discovery order key is none of those, and a missing discovery time must not be used as an age.
- **Not certified by an index name.** Before anyone calls the provider a bounded keyset, the continuation has to be shown on the disjunction P5 emits, at an early page, inside a dense equal timestamp, at the zero-class boundary and near the end of that class, with the plan and the cost. The table above is that showing for a test-only column on sqlite 3.45.1, and it is incomplete: the equal class grows.

Eligibility (`eligible`) and `model_input_ready` are the other columns of the admission provider. They were not measured. An ordering proof does not deliver them.

## Limitations

Offline stand-in only. Production population of `discoveredAt`, and how many catalog keys fail to join a canonical `film.id`, was not read. The six-statement count is one trusted TMDB Film with no redirect; a longer redirect chain takes more rounds, still inside `IDENTITY_MAX_ROUNDS`. The VM-step proxy is sqlite 3.45.1, not a D1 production plan. The 3.46.1 scan figure is the reviewer's reproduction, not a number this run produced.

Documentation impact: [film-prediction-selection.md](../../reference/data/film-prediction-selection.md) (gap note), this page, the [evidence registry](../README.md) and the [prediction evidence index](README.md). No architecture or runbook change: the runtime flow is unchanged. No Mermaid change. UI QA: none.

[Registry](../README.md). No production write is authorized.
