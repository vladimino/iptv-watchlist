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

The 10 428 Films without a revision row in the census are the **potentially affected cohort**, not executed requests: only the requests below were made. Labels are anonymized: **historical** (the Film of the original failure, which the Controller's bounded read showed with a Film row, one trusted claim and no revision row), **LID** (requested by its LID; whether it has a revision row was not read), **canonical alias** (requested by its `film:tmdb:` id; it resolved to the same display digest as the LID Film, so the same Film), **redirect** (a legacy Film id redirecting to a survivor). "Unrecorded" means the value was not retained, not that it was checked.

### Per-case observations, first request of each (executor, owner Access session)

`token` is shown as recorded by the smoke script, which only kept whether a token value was truthy: **it does not distinguish `token: null` (with `tokenStatus: "unavailable"`, which `history` sets) from a missing field.**

| Case | HTTP, `cache-control`, latency | Verdict | display | watchlist | availability | personal | predictions | history | readiness |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| historical | 200, `no-store`, 3.9 s | `found` | `partial`, token present | `unknown`, token present; member and reason unrecorded | `present`, token present | `partial`, token present | `partial`, token present | `unavailable`, no truthy token | `displayReady` true; rule and the other two values unrecorded by the executor (the Controller's browser read of this Film recorded `catalogReady` `unknown` `metadata_unknown`, `predictionReady` `unknown` `prediction_unavailable`, `history_migration_pending`) |
| LID | 200, `no-store`, 4.8 s | `found` | `partial`, token present | `unknown`, token present; a later request recorded member `unknown`, reason `unresolved_listed_ids` | `present`, token present | `present`, token present | `conflict`, token present | `limited`, no truthy token | `displayReady` true, rule D1; other values unrecorded |
| canonical alias | 200, `no-store`, 4.1 s | `found` | `partial`, token present (digest equal to the LID case) | `unknown`, token present (digest equal to the LID case); member and reason unrecorded | `present`, token present (digest equal) | `present`, token present (digest equal) | `conflict`, token present (digest **differs** from the LID case) | `unavailable`, no truthy token | `displayReady` true; rule and other values unrecorded |
| redirect | 200, `no-store`, 4.5 s | `redirected` | `present`, token present | `unknown`, token present; member and reason unrecorded | `present`, token present | `present`, token present | `present`, token present | `unavailable`, no truthy token | `displayReady` true; rule and other values unrecorded |

All four carried the six sections and a `readiness` object. The whole-document digests of the sections are not published here; shortened digests were used only for equality between requests.

### Refusals and methods

| Request | Observed |
| --- | --- |
| Unknown id | `404`, `no-store`, `contract` and `identity` only, verdict `absent`; 0.8 s |
| Malformed id, missing id, duplicate `id` | `400`, `no-store`, `contract` and `identity` only, verdict `invalid` |
| `HEAD` of a found Film (with token) | `200`, received body length 0; `cache-control` and content type not recorded |
| `POST` (with token) | `405`, `Allow: GET, HEAD`; `cache-control` not recorded |
| `GET` without a token | `302` (the script followed no redirect); `cache-control` not recorded |
| `HEAD` and `POST` without a token | `302`, status only (a separate `curl`); nothing else recorded |

Refusals that reach the Worker were `no-store` where a header was recorded (the `404` and the three `400` cases). Latency is an observation, not a threshold. Refusals took 70 to 800 ms.

### Repeats

- **Stable repeats:** three consecutive requests each for the historical Film, the LID Film and the redirect: every section digest and the `readiness` digest were identical across the three. Observed invariant, not an atomic proof.
- **One earlier pair (LID Film):** a first and second request differed in the `predictions` section (its `token`) and in `readiness` (`predictionReady`); every other section was equal. The values on each side and the readiness rule were not retained. The token is the prediction-domain generation plus the digest of its pointer rows (including `updatedAt`), so a pointer or generation movement between the two requests would be consistent with it; **without a paired capture that is a hypothesis, not a proven write.**

### Contract expectation under a held marker (not an observation)

While the prediction-domain marker writes are `held`, the contract derives readiness rule P1 (`predictionReady` `unknown`, `prediction_unavailable`) for every found or redirected Film, even where `prediction_film_diagnostics` reports `current` or `stale`. Only the historical Film's `predictionReady` was recorded as observed (by the Controller). For the other cases it is the contract's expectation. Comparing raw readiness booleans with the diagnostics is not a valid parity check and is not a defect; the marker was not switched.

### Controller's diagnostics read of the same Films

All `200`, `atomic=false`, index agreed: one Film recorded fingerprint and prediction, `compatible`/`current`; two Films (the LID Film and the survivor of the redirect) `stale`/`profile_changed` with `film_features_unknown`; the legacy storage id of the redirected Film is separately `not_recorded` and is not its survivor.

## Fresh readback after the smoke (Controller)

Schema 55; Film/Person `d1`/`open`, generation 2, fence OK; prediction writes held; 6 rows read, 0 written; equal to the readback after the #1109 deploy.

## Limits and not proven live

- **Per-request D1 statement count:** the Worker invocation telemetry did not expose it; the bound of 40 statements (2 for evidence) is proven offline only (`tests/film-aggregate.mjs`, `tests/film-readiness.mjs` and the registered-route audit `tests/film-aggregate-route-audit.mjs`). A shared D1 count with other producers is not a per-request proof. Accepted by the owner as G2 and B in the [activation GO](https://trello.com/c/zh0cfDWK#comment-6b0b2d7cdf2fe9917a04c5f2); no instrumentation was added.
- **Authorization rejections of the Worker:** expired, wrong audience, wrong issuer, service token, not the owner, unconfigured and garbage assertions are proven **offline** through the exact built Worker (`tests/film-aggregate-route-audit.mjs`). Live, only the missing credential was exercised (edge `302` for `GET`, `HEAD` and `POST`). The other live rejection checks need a forged, expired or foreign credential; none was created or obtained, and Access was not changed. The Worker's own `403` answers for `HEAD` were therefore not observed live.
- **Readiness parity P3, P5, P6 live:** not provable while the prediction marker is held (P1 applies); verified offline only.
- **Not done and not authorized here:** no backfill or repair of missing revisions, no migration, flag, Scheduled Task, Access, marker or producer change, no consumer switch, no AIR-666 retirement. AIR-648 remains open until the Controller decides the disposition of the residual gates above.
