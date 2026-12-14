# AIR-899 S5b-R: the gap before the first traversal request

- Card: [AIR-899](https://trello.com/c/dBmAI1Jw). Handoff: [comment](https://trello.com/c/dBmAI1Jw#comment-6b1fcb5a7082ef2c1df6d3d8).
- Offline only. No shadow, no production read, no seventh run.

## What is confirmed

On attempt 6 the in-flight statement was one `select` of `sqlite_master` with four binds, class `exact_name`, page 0. The provider produced no response. The harness aborted it at 120 s (`provider_network`, reader reason `film_search_unavailable`). That duration is the request timeout. It does not show whether SQLite or the provider was slow, and it does not by itself show a dead connection.

`deriveClassQueries` runs after the index image check and before the class loop. The old gram loop called `gramPostings` and `bestTierForQuery` once per distinct interior gram, and each of those walks the catalog. On a synthetic catalog (mixed Cyrillic, CJK and short tokens, no production rows):

| Films | Old | One-pass |
| --- | --- | --- |
| 80 | 10 ms | 2 ms |
| 400 | 461 ms | 9 ms |
| 1,200 | 4,248 ms | 25 ms |
| 15,500 | not timed | 303 ms |

The queries and witnesses matched at 80, 400 and 1,200 films, including the Unicode and short-token cases. The 15,500 timing is the one-pass function only.

## What is not confirmed

A long local computation can leave the HTTP connection idle, and the next request can then sit until the 120 s timeout. This measurement does not show that sequence on the provider. No saved transport log from attempt 6 records the idle gap separately from the request. The local timings are not a provider root cause.

## What changed

The gram counts are collected in one pass. A gram whose normalized form differs from the raw trigram still uses the previous per-catalog scan, so that case does not change. The reader, the schema, the caps and `schemaVerdict` are unchanged.

## Next experiment, not authorized here

One read-only request for the same `sqlite_master` select, after a pause of the measured derivation length, once on the connection that did the load and once on a new connection. A difference isolates the transport. It does not need another full export, rebuild or eight-class walk. An identical seventh full run is not the default.
