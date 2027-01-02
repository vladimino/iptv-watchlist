# Collections domain

The D1-native writer and read model of [ADR 0321](../../adr/0321-collections-are-derived-from-provenance-and-exclusions.md), over the [0119 tables](../data/d1-schema.md#collections-migration-0119-applied-30-dec-2026). [`/api/collections` and the `collection_*` tools](../api/collections.md) call them; the merge handling is wired into `mergeFilms`.

| Module | Role |
| --- | --- |
| [`src/collections-store.js`](../../../src/collections-store.js) | the one writer, the composition read, exclusions and import storage |
| [`src/collections-read.js`](../../../src/collections-read.js) | progress, filters, sorts and paging |
| [`src/domain/collections.js`](../../../src/domain/collections.js) | pure computations |
| [`src/collection-merge.js`](../../../src/collection-merge.js) | the statements of a Film merge |
| [`src/collections-import.js`](../../../src/collections-import.js) | resolution, admission and the bounded import step |
| [`src/collections-api.js`](../../../src/collections-api.js) | the one command layer of the browser API and MCP |
| [`src/collection-events.js`](../../../src/collection-events.js) | the `collection` Events and the completion date |
| [`src/collection-evaluator.js`](../../../src/collection-evaluator.js) | the milestone evaluator and the hourly pass |

## Composition

Active members are the Films with a recommendation or a manual addition in the collection, minus local exclusions, global exclusions and removed Films. Nothing stores membership.

- A repeated edition of a source adds no row and retracts none. The first stored name and URL of a source key stay.
- An addition, manual or imported, records provenance and never lifts an exclusion; the answer names the resulting visibility (`active`, `excluded_local`, `excluded_global`, `hidden_removed`).
- Removing a Film from a collection is a local exclusion. Restore deletes only the exclusion row, so lifting a global exclusion brings back every earlier membership without a local exclusion.
- A merged (redirected) Film id resolves to its survivor.
- Deleting a collection cascades to its recommendations, additions, local exclusions, imports and baseline only.

## One change to many Films

`planMembers` and `applyMembers` (AIR-1324) apply the single-Film rules to up to 1,000 Films: set reads, one statement that must change exactly the planned rows, and one Event in the same D1 batch, so the package is written whole or not at all. An unknown Film refuses the list. The [action](../api/collections.md#one-change-to-many-films-collection_members) owns confirmation and replay. Offline, on 1,000 Films, `run` took about 30 reads and 170 batch statements.

## Moving an exclusion and answering an item (AIR-1264)

`moveExclusion` turns a local exclusion into the global one or back in one batch with one Event (`excluded_global`, or `excluded` with `fromGlobal`). `answerImportItem` is the one change of an ended item: the owner's match gives a waiting item the outcome of its own one-item import, and «Не фильм» stores `refused` / `owner_not_film`. Both need no schema change and work whatever the state of the import ([commands](../api/collections.md#admin-section-списки)).

## Imports

`openImport` stores the items first. It is idempotent by key; the digest covers the collection, the source and the items regardless of their order, and a different content is refused. `settleImportItems` takes a list of items, each with a resolved `film.id` or a final `unresolved`/`refused` reason. It reads them with set reads and writes up to 25 items in one batch, each item with its own statements conditioned on the item being `pending` and the import `open`, so outcome and recommendation commit together and a settled item answers its stored outcome. A refused batch writes nothing and its items are written one by one. A supplied year more than one away from the Film's year leaves the item `unresolved` (`year_mismatch`). Outcome precedence: removed, excluded globally, excluded locally, already a member, added. The items travel to D1 in several statements of one batch, so no bound value nears its 2,000,000-byte limit.

### Resolution and admission

`runImportStep` takes at most 50 pending items in random order and makes at most 5 admission attempts a call. It resolves all taken items with set reads, settles the catalogue's answers, reads the new movies' documents up to five at a time, admits the verified ones together through [`admitTmdbMany`](../../architecture/film-person-lifecycle.md) (one result per Film) and settles them together. A second item naming a movie already taken is resolved again after it. One `collection_import` run of `/mcp/site` takes [several such steps](../api/collections.md#run-of-several-steps).

1. The catalogue answers by the supplied `film.id` (a merged id follows its redirect) and by trusted, non-conflicting external ids, including the movie TMDB id. Ids naming two Films, or an id the found Film contradicts, leave the item `unresolved` (`identity_mismatch`).
2. Otherwise a movie TMDB id is verified by a fresh TMDB movie document and admitted through the one admission coordinator with the proof kind `collections_import`. Its digest binds the source, the TMDB id, the import and the item key; the item must still be open. A year more than one away from the release year is checked before admission.
3. Otherwise the item is `unresolved`: `no_trusted_identity`, `film_unknown` or `external_id_unknown`. A title and a year are never identity.

Final refusals: `not_a_movie` (TMDB 404), `policy_excluded` (the presented-film policy, an adult movie, or the [owner's exclusion](../../adr/0321-collections-are-derived-from-provenance-and-exclusions.md#amendment-1-2027-01-01-the-owners-exclusion-applies-to-an-import): the excluded TMDB id list or a movie admission row that is not current; it is asked at step 2 before TMDB, so a Film the catalogue already holds is still resolved at step 1), `title_missing` and the coordinator's conflicts (a retired id, an identity collision). Everything temporary (TMDB unavailable or cooled down, a live reservation, a lost race, a moved Film) leaves the item `pending`; a closed admission marker stops the step. A step with nothing left pending marks the import `processed`.

The report derives, with no stored counter:

- `newlyAdmittedFilms`: Films whose TMDB claim carries the provenance of this import;
- `size.after`: active members now; `size.before`: the same without the members this import added.

## Events and milestones

The writer publishes the owner's actions and one Event per import with the change ([Event kinds](events.md#collection-events-списки-air-1265)). Milestones come from `evaluateCollection`, which compares live composition and watched facts with `collection_baseline` in a viewing step and then a composition step (ADR 0321 decision 8; the rules are the pure `milestonePlan`). The new baseline and its Events commit in one batch, compare-and-swap on `revision`; the Event id is derived from the collection, revision and transition. An imported addition is a Film with an `added` import item of this collection.

It changes nothing when Events are not on D1, the Personal facts cannot be read, or a Letterboxd archive import job is `running` and was updated in the last two minutes. It is called after Collections commands, a changed watched or rating fact, Film removal, restore and merge. Bulk fact writers (the archive import) do not call it: the hourly pass picks them up.

The hourly Worker tick runs `sweepCollections`: up to two pages of 50 collections from `collection_evaluation_cursor`, held only by the owner's «stop all». It first closes (`closed`) an open import not updated for 24 hours.

## Film merge

`mergeFilms` moves recommendations, manual additions, both exclusion kinds, import item references and baseline members to the survivor in its own batch. Rows that collide on the survivor unite and keep the earliest time; a united baseline member is watched when either was.

## Progress, filters and sorting

- Progress is watched active members over all active members, unreleased ones included, floored to a whole percent. An empty collection is 0% and not complete.
- Watched is the consumed rule of the Personal consumer seam (`readPersonalMarks`): a watched fact or a rating. When Personal facts cannot be read, progress and segments are unavailable.
- Other facts come from their owners by `film.id`: title from the canonical title read, year from Film metadata, Watchlist membership, the current programme (`archive`, `soon`). Release state is read from Film metadata (`readReleaseMarks` in `src/collections-read.js` over `film_release`) and computed at read time: `released`, `unreleased` or `unknown` (no stored fact), never guessed; where the release store does not exist it is `unavailable`. The overview also answers `sourceCount`, the distinct independent sources of each collection's active members.
- Filters and sorting apply before paging and never change progress. A filter whose facts cannot be read is refused (`collections_filter_unavailable`), never answered with an empty list. An `incomplete` programme read returns only proven members and is reported in `sources.programme`.
- Overview conditions `programme`, `watchlist` and `release` must hold for one and the same unwatched Film.
- Overview progress conditions: `completed`, `overHalf` (strictly more than half), `remainingPercentBelow`, `remainingCountBelow`; an empty collection matches neither remainder condition. Sorts: `name`, `progress`, `remaining` (unwatched count).
- The Film page reads one Film's standing (`readFilmMemberships`), the main page filter the members of the chosen collections (`readSelection`, `selectedFilmIds`).
- Collection page filters: `watched`, `watchlist`, `programme`, `release`, `rated`, `rating`, `prediction`, `genre` (several are AND), `country` (several are OR), `started`, `anticipated`, `lastChance`, `rare`, `sourceKey`, `year`, `yearFrom`, `yearTo` ([values](../api/collections.md)). Sorts: `title`, `year`, `sources` (number of independent sources), `added`. The forecast comes from the Person page's prediction reader and never stands for the owner's rating; started marks and «Особо жду» come from their owners and are refused when unread.

## Bounds and reads

One call reads at most 20,000 active member rows and 500 collections, an import holds at most 2,000 items, a page at most 200; exclusions are bounded like members; past a bound the call is refused, never truncated. A write whose referenced Film or collection moved is `collection_write_conflict` and is repeated. Members of all requested collections are one statement over the primary keys; owner facts are set reads in chunks. No read writes.
