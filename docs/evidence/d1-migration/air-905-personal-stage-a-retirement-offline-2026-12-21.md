# AIR-905: Personal Stage A G5 retirement (offline), 21 Dec 2026

**Verdict:** Offline code retirement of leftover Stage A readers and writers after G4 (AIR-904). No production D1/R2 write, flag, Task, Access, schema apply, import, cutover or physical deletion.

**Used by:** [AIR-905](https://trello.com/c/oqiSYf3Z), [ADR 0246](../../adr/0246-personal-facts-are-d1-native-relational-facts-by-film-id.md) G5.

## Scope delivered

After Stage A is open at its flip generation:

- `RatingsD1.overlayView` / `viewItems` strip personal fields and do not read `ratings_view`.
- `overlayFactView` pages fact-bearing `personal_fact` rows joined to trusted `tmdb` / `letterboxd` claims (no watchlist flag).
- `projectView` / `viewComplete` write nothing to `ratings_view`.
- Finds consumed SQL uses `personal_fact` (watched=1 or a known rating). Membership stays the Watchlist EXISTS clauses.
- `LetterboxdFacts.diaryLinks` / `resolveAlias` / `knownMovieIds` / `confirmedFilmRating` read Film claims, not `links.json`.
- `noteConflict` is a no-op; `applyFilmsListScan` returns `retired:true`.
- New Watchlist promotions enqueue `retention` and `removal_enqueue` (plus `membership` in sync mode). `scan_facts` is not inserted. Leftover pending `scan_facts` complete with `facts:retired:<snapshotId>` and do not call `applyWatchlistScan`. The pre-admission `drainEffects({only:['scan_facts']})` is removed (S5a, AIR-826).
- Watchlist identity no longer skips a new lid for a missing Personal `factKey` (`src/letterboxd-diary-identity.js`). S5a LID-first page check proceeds without a `scan_facts` link record. Diary still skips when the Personal record is missing.

Kept until AIR-915: lineage, history, retained proofs, Stages B/C, `ratings_domain_authority.generation` compat bump. Physical DROP of `ratings_view` / `ratings_document` and deletion of shared R2 objects is a separate exact owner GO.

## Tests

`tests/personal-stage-a-retirement.mjs` plus updates to Watchlist effect, Letterboxd Sync, Finds page and footer overlay tests. No production observation.

## Production

None. A deploy of this code is inert until Stage A is already open; it authorizes no live write.
