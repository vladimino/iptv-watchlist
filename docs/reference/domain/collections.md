# Collections domain

The D1-native writer and read model of [ADR 0321](../../adr/0321-collections-are-derived-from-provenance-and-exclusions.md), over the [0119 tables](../data/d1-schema.md#collections-migration-0119-applied-30-dec-2026). No HTTP route, MCP tool or import admission calls them yet; the merge handling is wired into `mergeFilms`.

| Module | Role |
| --- | --- |
| [`src/collections-store.js`](../../../src/collections-store.js) | the one writer, the composition read, exclusions and import storage |
| [`src/collections-read.js`](../../../src/collections-read.js) | progress, filters, sorts and paging |
| [`src/domain/collections.js`](../../../src/domain/collections.js) | pure computations |
| [`src/collection-merge.js`](../../../src/collection-merge.js) | the statements of a Film merge |

## Composition

Active members are the Films with a recommendation or a manual addition in the collection, minus local exclusions, global exclusions and removed Films. Nothing stores membership.

- A repeated edition of a source adds no row and retracts none. The first stored name and URL of a source key stay.
- An addition, manual or imported, records provenance and never lifts an exclusion; the answer names the resulting visibility (`active`, `excluded_local`, `excluded_global`, `hidden_removed`).
- Removing a Film from a collection is a local exclusion. Restore deletes only the exclusion row, so lifting a global exclusion brings back every earlier membership without a local exclusion.
- A merged (redirected) Film id resolves to its survivor.
- Deleting a collection cascades to its recommendations, additions, local exclusions, imports and baseline only.

## Imports

`openImport` stores the items first. It is idempotent by key; the digest covers the collection, the source and the items regardless of their order, and a different content is refused. `settleImportItem` takes a resolved `film.id` and commits the outcome and the recommendation in one batch, conditioned on the import being `open`; a settled item answers its stored outcome. A supplied year more than one away from the Film's year leaves the item `unresolved` (`year_mismatch`). Outcome precedence: removed, excluded globally, excluded locally, already a member, added. Resolution by trusted external id and admission of unknown Films are not part of this module.

## Film merge

`mergeFilms` moves recommendations, manual additions, both exclusion kinds, import item references and baseline members to the survivor in its own batch. Rows that collide on the survivor unite and keep the earliest time; a united baseline member is watched when either was.

## Progress, filters and sorting

- Progress is watched active members over all active members, unreleased ones included, floored to a whole percent. An empty collection is 0% and not complete.
- Watched is the consumed rule of the [Personal typed reader](../data/d1-schema.md): a watched fact or a rating. When Personal facts cannot be read, progress and segments are unavailable.
- Other facts come from their owners by `film.id`: title from the canonical title read, year from Film metadata, Watchlist membership, the current programme (`archive`, `soon`). Release state comes from an injected reader; while none exists it is `unavailable`, never guessed.
- Filters and sorting apply before paging and never change progress. A filter whose facts cannot be read is refused (`collections_filter_unavailable`), never answered with an empty list. An `incomplete` programme read returns only proven members and is reported in `sources.programme`.
- Overview conditions `programme`, `watchlist` and `release` must hold for one and the same unwatched Film.
- Overview progress conditions: `completed`, `overHalf` (strictly more than half), `remainingPercentBelow`, `remainingCountBelow`; an empty collection matches neither remainder condition. Sorts: `name`, `progress`, `remaining` (unwatched count).
- Collection page filters: `watched`, `watchlist`, `programme`, `release`, `rated`, `sourceKey`, `year`. Sorts: `title`, `year`, `sources` (number of independent sources), `added`. Prediction, genre and country filters are not implemented.

## Bounds and reads

One call reads at most 20,000 active member rows and 500 collections, an import holds at most 2,000 items, a page at most 200; past a bound the call is refused, never truncated. Members of all requested collections are one statement over the primary keys; owner facts are set reads in chunks. No read writes.
