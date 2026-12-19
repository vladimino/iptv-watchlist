# AIR-966: skip an unchanged Film search-index unit

19 Dec 2026. Offline and read-only. Coordination: [AIR-946](https://trello.com/c/HMHo39uc). Card: [AIR-966](https://trello.com/c/pmBjtfKF). Code base: `origin/main` `ee461356`. No production SQL, write, sync, model, TMDB, discovery, flag, Task, Access, migration or cutover. Billing was not retried.

## Question

Ordinary inventory writers always deleted and reinserted a Film's `film_search_term` and `film_search_sort` rows, including when the derived unit was already exact. The card asks for a cheap skip of that unchanged full update, and a partial delta only if it is cheaper in total reads, writes and CPU and keeps semantics.

## Sampled Analytics, 18 Dec 2026 UTC

Source: GraphQL `d1QueriesAdaptiveGroups` for database `iptv`. Sampled estimates, not billed rows. The AIR-946 baseline for that day is 410.160M reads / 2.334M writes / 1.296M CPU ms.

The card cited the two top term statements: `INSERT INTO film_search_term` 20-wide chunks 85,280 writes and `DELETE FROM film_search_term WHERE film_id = ?` 62,977 writes (148,257). A bounded ranking through limit 200 found the rest of the family:

| Statement family | Executions | Writes | Reads |
| --- | ---: | ---: | ---: |
| `INSERT INTO film_search_term` (all observed chunk widths) | — | 160,034 | — |
| `DELETE FROM film_search_term WHERE film_id = ?` | 3,355 | 62,977 | 129,309 |
| `INSERT INTO film_search_sort (film_id, sort_key, unnamed) VALUES (?, ?, ?)` | 3,782 | 7,564 | 0 |
| `DELETE FROM film_search_sort WHERE film_id = ?` | 3,413 | 3,386 | 3,386 |

Packed `film_id IN (...)` owner shapes were not in that top 200. Sort writes are real and smaller than term writes. The 23 observed `film_search_*` shapes sum to about 234,000 writes that day.

## Offline caller mapping

Every inventory writer plans the unit through `planFilmSearchIndexUnit`, `planFilmSearchMergeUnit` or `planOwnerIndexUnits`. Before this change those planners always emitted `planFilmSearchReplace` / `planFilmSearchReplaceMany`. `writeFilmFacts` skips the whole batch only when the facts plan is a noop. The localization reconciler already treats an exact index as noop; restore and backfill still replace.

On the sqlite D1 stand-in over the real migration chain, after seeding `film:tmdb:603` with original title `The Matrix` and aliases `Матрица`, `Neo` (18 term rows, sort `the matrix`):

- a metadata-only `writeFilmFacts` (`runtime: 136`) left the stored unit byte-identical and still ran `DELETE`/`INSERT` of terms and sort;
- a credits-only `mutateFilm` did the same.

Stand-in `rows_written` of those batches includes domain writes, so it is not the index-only cost.

## Replace, skip and delta cost

SQLite `total_changes()` on the same fixture, index statements only. These are table-row changes, not D1 `rows_written` (D1 also counts the term and sort indexes).

| Case | Table-row changes |
| --- | ---: |
| Replace an already exact 18-term unit | 38 |
| Read the stored unit, then assert COUNT, expected terms and sort | 0 |
| Replace after adding alias `Matrix` (24 terms) | 44 |
| Row delta after that alias (10 deletes, 16 inserts; 15 stored rows change `name_id`) | 26 |

`name_id` is the ordinal of the distinct normalized name set. Adding an alias can renumber later names, so a row delta rewrites most of the unit and still needs the stored-unit read. Skip removes the proven unchanged rewrite. Delta was not taken: it adds a second maintenance primitive, extra comparison work on every changed write, and the measured write saving is on name-changing updates that the card did not require once skip exists.

Skip adds two planning reads of the stored unit and in-batch exact assertions. Ordinary writers read that stored unit in the same round trip as the name inputs. The localization reconciler already reads the stored image and hands it to the planner, so classification does not read it twice. Those assertions reuse the reconciler image check (COUNT, chunked term `EXISTS`, sort `EXISTS`) through the writer's existing `film_person_cas` fence. They write no term or sort row. A missing or stale unit still replaces. An image that moves between plan and commit refuses the whole batch.

## Change

`planFilmSearchIndexUnit`, the merge survivor unit and an owner edit whose every affected Film is already exact now keep the stored unit. Restore, backfill, fixtures and `planFilmIndexUnit` still replace. Serving, ranking, authority and rollout are unchanged.

Parity: `tests/film-search-index-skip.mjs` covers terms, sort, aliases, redirects, merge, delete, the fenced batch, a fresh index, stale repair, and failure/replay.

## Limits

The 18 Dec figures do not say what fraction of the 3,355 term deletes were unchanged units. Production before/after belongs to natural load after deploy. This note is not O5 acceptance and not a Billing claim.
