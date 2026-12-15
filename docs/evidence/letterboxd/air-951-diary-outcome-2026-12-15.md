# AIR-951: a failed Diary is not a finished Ratings slot

15 Dec 2026, offline. No production read or write.

The Diary phase of a Letterboxd slot treated a run that had moved to `removal` as Ratings `finished` without reading `diary.outcome`. A Diary `blocked` / `rate_limited` / `failed` summary, including HTTP 403, a challenge page and a shared-cooldown skip, still advances the run so reconciliation can run. That handoff was stored as a Ratings success and the slot read model then reported `healthy` with `ratings.lastSuccessAt` at the handoff time. `tests/letterboxd-sync-ratings.mjs` now requires `http_403`, `challenge`, `upstream_cooldown` and `http_429` to stay non-success, and a zero-page `recent_window` to stay an error. A Diary that read at least one page stays `finished`, including when no rating changed.

The footer no longer attaches the retired ratings-only refresh. While Watchlist writes are open on D1, the Watchlist footer line uses `watchlist_current.last_success_at` and the last attempt outcome, not `sync.json` `updatedAt`.

The live read model uses the Worker's own Ratings and Watchlist bindings. It reads the Ratings run only while that authority is open, and it applies the run only to the slot the run names. A known 403, 429 or header challenge is recorded before the response body is read. A confirmed Watchlist challenge is the typed reason `challenge`. The attempt column stays the bare outcome; the reason is the matching slot event. The verified Ratings clock is the Diary cursor when it can be read. A held, absent, unreadable or contradictory Watchlist marker is not filled from the EPG clock. A 403 the shared classifier calls a challenge is stored as `challenge_page_N`. A terminal cooldown skip stays `upstream_cooldown`, not `http_429`. The attempt column keeps that reason after a colon (`rate_limited:upstream_cooldown`). Stored slot rows are not rewritten.

Why Letterboxd started answering with a challenge on 15 Dec 2026 is not established here. No extra upstream request was made. A code rollback does not rewrite slot rows already stored as `finished`.
