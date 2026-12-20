# AIR-958 S11c: retirement of the Ratings-link prerequisite of a live lid claim

20 Dec 2026. Offline on the real migration chain. Owner GO to continue S11 after AIR-957 S11b Done and deployed (merge `7be54512`). No production read or write, flag, Scheduled Task, Access change, forced Producer run, retry, reset or Watchlist edit.

Card: https://trello.com/c/71xYlxqZ. Exit condition: ADR 0241 decision 10 — the admission proof carries the `letterboxd` claim; the Ratings-specific bridge stays the repair path for historical Films only. Related: [AIR-957 S11b](air-957-s11b-alias-identity-reader-retirement-2026-12-20.md), [AIR-956 S11a](air-956-s11a-film-facts-writer-retirement-2026-12-20.md), [AIR-910 S6](https://trello.com/c/sLdjAMQB) ([baseline consumers](air-910-baseline-route-consumers-2026-12-15.md), [baseline deletion](air-910-baseline-deletion-2026-12-15.md)). Native AIR-975 S8c checkbox remains open; owner GO continue S11 does not wait on the switch.

## Remaining reachable prerequisite (this delivery)

Unified LID-first admission (Diary and Watchlist at `d1`) already writes both trusted claims in the S2 batch. After that commit, `linkSettled` still waited on `bridgeDiaryFilm` (the Personal Ratings alias/record link) and, on success, handed the pair to `ensureLetterboxdClaims` (`claim_pending`). A Ratings miss became `link_failed` / `link_conflict` even though the lid claim was already stored. That was the remaining permanent Ratings-link gate on a live verified lid claim.

## Code search (this delivery)

| Path | Finding |
| --- | --- |
| `src/letterboxd-diary-identity.js` `settleUnifiedLidClaim` | After S2 `admitted` / `attached` / `present`, identity settles and the pending entry is cleared. Personal Ratings is best-effort under the reservation guard and never records `link_failed` / `link_conflict` or `claim_pending` for that live path. Diary and Watchlist share the helper. |
| `src/film-admission-unified.js` | Unchanged. LID-first writes `letterboxd` and `tmdb` in one fenced batch; provenance `unified_admission`. |
| `src/discovery-unified-admission.js` | TMDB-first `admitUnified({tmdb})` only. No lid argument, no `ensureLetterboxdClaims`. No lid debt. |
| `src/canonical-letterboxd-claim.js` | KEEP. `planLetterboxdClaim` still requires the authoritative Ratings link. Historical repair only. |
| `src/letterboxd-facts.js` `ensureChunkClaims` / `commitBaselineChunk` | KEEP. Verified baseline-import pairs are still offered after the chunk receipt. Inferred items are still never offered. |
| Legacy `admitVerifiedFilm` / `writeReceipt` / `link_failed` repair / trusted-bridge shortcut | KEEP. Those paths still link Personal Ratings and may hand off to ADR 0184. They are the historical writer, not live unified admission. |
| `if(!own.factKey)` skip | KEEP. Missing Personal record skips intake of the shared identity document. That is not a lid-claim prerequisite. |

## KEEP: inferred import and R2 receipts (AIR-910, not repeated)

ADR 0258 already retired `admitInferredFilm`, `admitInferredAtD1` and the pre-canonical Ratings-link effect. Historical chunk receipts remain readable (`importKey` / `commitBaselineChunk` replay). Accepted-chunk recovery and the Admin ZIP path are retained. No separate S12 blocker: the remaining inferred outcome is the accepted historical-inferred repair (ADR 0255), not a live trusted-claim writer.

## Real-schema regression

`tests/ratings-link-lid-claim-retirement.mjs` on the sqlite3-CLI D1 stand-in (full numbered migration chain).

- LID-first `admitUnified` with no `ratings_document` rows writes both trusted claims. `catalogFilmIdentityBridge` is `ok` for the lid. No Ratings document is created.
- Diary and Watchlist wiring: a Personal alias already pointing at another movie still admits both claims and settles identity (`settled`, no pending entry). Personal ownership is unchanged.
- Happy-path wiring: Ratings still links when the record is free; identity no longer stays as `claim_pending`.

TMDB-first no-lid-debt remains the existing `tests/film-admission-tmdb-first.mjs` contract (`lid_not_allowed`, no `letterboxd` row). ADR 0184 Ratings refusals remain `tests/canonical-letterboxd-claim.mjs`.

## Out of this delivery

No Watchlist edit, flag, force, production write, merge, S11a/S11b repeat, destruction of Ratings data, new backfill, or change of Personal ownership. Code revert restores the unified `linkSettled` Ratings gate; it does not roll back data.
