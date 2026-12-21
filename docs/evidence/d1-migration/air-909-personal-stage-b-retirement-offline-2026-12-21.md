# AIR-909: Personal Stage B G5 retirement (offline), 21 Dec 2026

**Verdict:** Offline code retirement of the leftover Stage B document paths after G4 (AIR-908). No production D1/R2 write, flag, Task, Access, schema apply, import, cutover, producer run or physical deletion.

**Used by:** [AIR-909](https://trello.com/c/9f4QnKfv), [ADR 0246](../../adr/0246-personal-facts-are-d1-native-relational-facts-by-film-id.md) G5.

## Reachability inventory

Every reader and writer of `letterboxd/diary/history.json`, `letterboxd/diary/state.json` and `enrichment/removal-rating-lookups.json` in `src/` and `scripts/`, after a recorded Stage B flip:

| Path | Before this change | After |
| --- | --- | --- |
| `RatingsD1.readOwned` / `observeOwned` / `casOwned` (all Worker callers: `LetterboxdDiary`, the removal queue in `enrichment.js`, `LetterboxdRatings`) | route answers or fails closed; without the route wired, the frozen `ratings_document` was read | **retired**: no `ratings_document` fallback after a recorded flip, route or not |
| `RatingsD1.putOwned` | route writes rows; without the route, refused at commit by the B slice fence | **retired before the batch**: `refused`, nothing built |
| Seed relational queue (control rev 1, no lookups) | read as absent, so the empty base was the version 1 queue: an enqueue took the version 1 branch, dropped the event reference and stored `legacy=1`; the pipeline answered `storage_unsupported` | **retired**: read as an empty version 2 queue, no etag |
| `LetterboxdRatings.storageState` (ADR 0161 guard) | checked the reconstructed documents' `schemaVersion` and a stored cursor row | **replaced** by the I4 schema while B is open; reported `storage` shape unchanged |
| `film-history-sources.js` Diary sources | rows while B is open; legacy branch only while no flip is recorded | unchanged (pre-flip branch kept) |
| `scripts/events-history-import-production.mjs` `fetch-removal-queue` | stops `removal_queue_authority_moved` on a recorded flip | unchanged |
| G2/G3 tooling (`personal-diary-freeze`, `-import`, `-recovery*`, `-cutover`, their scripts) | refuse after a recorded flip | unchanged; the cutover flip bump retires with AIR-915 |
| R2 fallbacks in `letterboxd-diary.js`, `letterboxd-ratings.js`, `enrichment.js` | reached only when the Ratings domain is not installed (local stand-in); a flip needs it installed | unchanged; R2 fallback retirement is Stage C (ADR 0246 decision 9) |

Kept: the Stage B route (the guarded B authority path, carrying the sync-epoch, reservation, admission and executor guards), the B slice fence, the compat generation bump (AIR-915), A/C authority and guards, raw evidence. Not deleted: the frozen `ratings_document` rows and the R2 copies of the three keys (separate owner GO).

## Tests

`tests/personal-stage-b-retirement.mjs` (new): on scratch D1 from the real migration chain, a pre-flip document write without the route still works; with B `open`, `held` and `closed` after a flip and no route, each B key refuses read, observe, put and CAS with valid stored documents left byte-identical, while a Stage C key still writes; with the route, the frozen document stays unread; the seed queue reads as version 2 and a CAS enqueue keeps its reference (`legacy=0`, one `personal_removal_ref`); an unchanged apply writes nothing; the ratings harness reports `storage_unsupported` without B rows and `supported` with B open, writing and fetching nothing. The no-route and seed-queue blocks fail against unchanged `main` sources. `tests/personal-guards.mjs` now expects the B read to fail closed after the flip, as for C.

## Production

None. A deploy changes behaviour only where a Stage B flip is recorded, and then only the three paths above; it authorizes no live write. Rollback is a code revert and restores no document authority.
