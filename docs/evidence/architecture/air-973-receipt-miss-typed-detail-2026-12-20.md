# AIR-973: applied `film_facts` read miss and empty typed film page

20 Dec 2026. Offline. Card: [AIR-973](https://trello.com/c/3NPlyGpf). Identity of `film:1Irc` is The Adventures of Tintin (2011), not The Courier. No production write, Watchlist edit, S8c, flag, Task, Access, forced Producer run or Events `film_id` backfill.

## Observed stop (read-only, 20 Dec 2026 Madrid)

Natural hourly tick ~11:00 Madrid, chain `pw_42c1a124_3` epoch 3 pass 1, origin `epg`, runKey `epg:933bc87b-860d-4467-bff4-bd2c5ca7f158:543`. First-cause: phase `unit`, `receipt_state_conflict`, kind `film_facts`. The same apply still wrote: receipt `epg:film_facts:bb7745ba…` created 11:09:04.501 / applied 11:09:04.645 Madrid, planned revision 7 → applied 8, attempts 1. Unsettled receipts on this target: 0. Later ticks (~11:24 Madrid, epoch 7) had already passed `film:1Irc` lexicographically; a later passing cursor does not retire the misclassification.

`interpretApply` maps an applier `unknown`/`pending` to pass-level `receipt_state_conflict`. `finishAttempt` after an atomic write reads the receipt; a miss plus a lost `atomic_mark_missing` CAS (the row is already `applied`) still returned `unknown`. A true forgetful writer (E5, receipt never applied) remains `unknown`.

## Empty film page

Typed `film-detail/1` `sections.metadata` omitted `poster` and `synopsis` even though `film_metadata` holds both columns (`payload_json` `{}` is not the catalog). `pageFromTyped` therefore had no poster or synopsis. `fillFilmPage` also hid the synopsis block when `catalogRoute` was set (typed detail always sets it). Watchlist overlay can still carry programme poster/synopsis; a typed-only view (catalog route, Events, search) did not.

Events English on this Film is a separate consumer path (`event_ref.film_id` null; no Tintin `event_ref`). Out of this fix.

## Offline proof

- `tests/canonical-receipts.mjs` section 13: first post-write `readReceipt` throws, retry sees `applied`, no `atomic_mark_missing` path.
- `tests/canonical-producer-adapters.mjs` section 7b: finishAttempt still answers `unknown` after every post-write miss; `applyFilmFacts` re-reads and returns `applied`. Section 7 (E5) still ends `unknown` / `atomic_mark_missing`.
- `tests/canonical-read-model.mjs`, `tests/film-detail-route.mjs`, `tests/film-page.mjs`: poster and synopsis on the typed sections and on a typed-only film page.

No production apply. Acceptance of the Producer stop remains a later natural tick.
