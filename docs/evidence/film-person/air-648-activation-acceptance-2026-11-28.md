# AIR-648: production acceptance evidence of the FilmAggregateV1 route (route activation only)

Captured 28 November 2026 (about 21:00 to 22:20 Madrid, 20:00 to 21:20 UTC) after the activation of the read-only internal route `GET`/`HEAD /api/internal/film-aggregate`. It records what was **observed**, not a present state: read the live deployment, markers and flags before relying on any value here ([AGENTS.md](../../../AGENTS.md)). It is route activation evidence only. It is **not** a public consumer switch, **not** the AIR-666 stage 6 retirement, and not an authorization of any production write. No response body, production Film id, credential or token is recorded; only statuses, booleans, shortened digests and latencies.

## Delivery

| Step | Reference |
| --- | --- |
| Activation GO (owner, scoped to AIR-648) | [Trello comment](https://trello.com/c/zh0cfDWK#comment-6b0b2d7cdf2fe9917a04c5f2) |
| Activation PR, merged | [#1100](https://github.com/vladimino/iptv-watchlist/pull/1100), merge `7e0196d5b268e855d1cb56335e04d4869491ef0b` |
| First production acceptance: **FAIL** (the owner's browser read of one historical Film answered `503 canonical_read_unavailable`) | [Trello comment](https://trello.com/c/zh0cfDWK#comment-6b0b3301302b42f23d7784d6) |
| Fix PR, merged | [#1109](https://github.com/vladimino/iptv-watchlist/pull/1109), merge `24e72828`; CI/CD run `46189364901`: three test jobs and `Deploy to Cloudflare` success |
| Executor smoke handoff | [Trello comment](https://trello.com/c/zh0cfDWK#comment-6b0b44b5dca5fd7cfc2f730b) |
| Controller regression smoke and residual instruction | [comment 1](https://trello.com/c/zh0cfDWK#comment-6b0b42b89fd19a6c9538a6a7), [comment 2](https://trello.com/c/zh0cfDWK#comment-6b0b456591ffd0d5788ece91) |
| Census of missing revisions (Controller, read-only) | [Trello comment](https://trello.com/c/zh0cfDWK#comment-6b0b417a5f0f5669875b2507): 13 991 Film rows, 10 428 without a `canonical_revision` row; no repair |
| Deployment observed after the smoke | version `ce5a789f-b0da-491b-9c0b-ff292dc31c1a` at 100 percent (#1110, 21:17:31 UTC); `main` descends from #1109 and the aggregate code did not change afterwards; latest CI/CD `46190536980` success |

## Root cause of the first failure

The resolver refused any Film in the read-set without a `canonical_revision` row. Every canonical writer reads a missing revision as the implicit revision 0 (`COALESCE(...,0)`) and the first bump inserts the row, so absence is the normal historical shape (10 428 of 13 991 Films per the census), not corruption. Seeded tests always inserted revision 1 and never covered it. #1109 removes only that refusal: absence stays in the identity read-set digest, so a row appearing or vanishing during a read still moves the fence (`identity_moved`); no backfill, no writer or CAS change. The offline regressions run through the real built Worker dispatch with Films that have no revision row (found by TMDB id and LID, a redirect between two such Films, a competing claim that stays `409 conflict`, an untrusted claim that stays `409 unverified`), with a revised Film as control.

## Live smoke (owner Access session, read-only, no mutation)

| Case | Observed |
| --- | --- |
| Found by `tmdb_<n>` (historical Film without revision), found by LID, found by `film:tmdb:` id | `200`, `no-store`, identity `found`, all six sections and `readiness` present |
| Redirected legacy Film id | `200`, identity `redirected`, six sections and readiness |
| Unknown id | `404 absent`, identity only |
| Malformed id, missing id, duplicate `id` | `400 invalid`, identity only, `no-store` |
| `HEAD` of a found Film | `200`, empty body |
| `POST` | `405`, `Allow: GET, HEAD` |
| `GET`, `HEAD` and `POST` without an Access token | `302` to Access at the edge (the Worker is not reached) |
| Latency, observed and not a threshold | found Films 3.9 to 4.8 s; refusals 70 to 800 ms |
| Repeat, three requests each, for one historical Film, one LID Film and the redirected Film | every section digest and `readiness` identical (observed invariant). One earlier pair of requests for one Film showed a changed `predictions` token and `predictionReady`; the token is the prediction domain generation plus the digest of its pointer rows including `updatedAt`, so a pointer write between the two requests explains it, but no paired capture was taken, so that is a hypothesis |

Per-case readiness and section statuses (sanitized): displayReady `true` (rule D1) for the found and redirected Films; `catalogReady` `unknown` (`metadata_unknown`); `predictionReady` `unknown` (`prediction_unavailable`); `history` `unavailable` (`history_migration_pending`) or `limited` for a Film whose legacy history is linkable; `availability` `present`; `watchlist` `unknown` with reason `unresolved_listed_ids` where unsettled admissions exist (a negative is never stated there); `display`, `personal` and `predictions` `partial`, `present` or `conflict` as the stored data dictates; every section carried a token except `history`.

## Readiness against the held prediction marker

At the time of the smoke the prediction domain marker writes were `held`. The contract then derives readiness rule P1, `predictionReady` `unknown` with `prediction_unavailable`, for **every** found or redirected Film, even where `prediction_film_diagnostics` reports `current` or `stale`. Comparing the aggregate's raw readiness booleans with the diagnostics is therefore not a valid parity check and is not a defect; the marker was not switched. The Controller read `prediction_film_diagnostics` for the same Films (all `200`, `atomic=false`, index agreed): one Film recorded fingerprint and prediction, `compatible`/`current`; two Films (a LID Film and the survivor of the redirect) `stale`/`profile_changed` with `film_features_unknown`; the legacy storage id of the redirected Film is separately `not_recorded` and is not its survivor.

## Fresh readback after the smoke (Controller)

Schema 55; Film/Person `d1`/`open`, generation 2, fence OK; prediction writes held; 6 rows read, 0 written; equal to the readback after the #1109 deploy.

## Limits and not proven live

- **Per-request D1 statement count:** the Worker invocation telemetry did not expose it; the bound of 40 statements (2 for evidence) is proven offline only (`tests/film-aggregate.mjs`, `tests/film-readiness.mjs` and the registered-route audit `tests/film-aggregate-route-audit.mjs`). A shared D1 count with other producers is not a per-request proof. Accepted by the owner as G2 and B in the [activation GO](https://trello.com/c/zh0cfDWK#comment-6b0b2d7cdf2fe9917a04c5f2); no instrumentation was added.
- **Authorization rejections of the Worker:** expired, wrong audience, wrong issuer, service token, not the owner, unconfigured and garbage assertions are proven **offline** through the exact built Worker (`tests/film-aggregate-route-audit.mjs`). Live, only the missing credential was exercised (edge `302` for `GET`, `HEAD` and `POST`). The other live rejection checks need a forged, expired or foreign credential; none was created or obtained, and Access was not changed. The Worker's own `403` answers for `HEAD` were therefore not observed live.
- **Readiness parity P3, P5, P6 live:** not provable while the prediction marker is held (P1 applies); verified offline only.
- **Not done and not authorized here:** no backfill or repair of missing revisions, no migration, flag, Scheduled Task, Access, marker or producer change, no consumer switch, no AIR-666 retirement. AIR-648 remains open until the Controller decides the disposition of the residual gates above.
