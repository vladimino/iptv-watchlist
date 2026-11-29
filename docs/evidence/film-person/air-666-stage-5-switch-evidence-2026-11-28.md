# AIR-666: scoped stage 5 switch evidence for the FilmAggregateV1 route registration (offline, no retirement)

Captured 28 November 2026 from the source and the offline suite of the [AIR-648](https://trello.com/c/zh0cfDWK) activation PR. **No production read or write, no Cloudflare access, no route call, no retirement.** This page answers one question for [AIR-666](https://trello.com/c/xKdDurOY) (ADR 0218 stage 6): *does registering the aggregate route (stage 5 reader switch) create a live D1 consumer of the `film_dimension` rows that stage 6 retires?* It is **not** a retirement GO and not an activation GO, and it does not replace the consumer check that stage 6 must still make against the live deployed version before any production retirement ([deployment runbook](../../runbooks/deployment.md), [retirement runbook](../../runbooks/film-dimension-retirement.md)).

## Claim and proof

| Claim | Proof |
| --- | --- |
| The registered route reads exactly one `film_dimension` row family: `dimension='localization'` (the display section's title input) | `tests/film-aggregate-route-audit.mjs` section 5: through the real built Worker dispatch, every D1 statement that names `film_dimension` in the served answers (`tmdb_5`, `l5`, the redirected `film:old:5`) contains `dimension='localization'`; none reads `fingerprint`, `prediction`, `metadata` or `identity` |
| No other module of the route reads the table | the same test counts the occurrences of `film_dimension` (comments removed) in `src/film-aggregate.js`, `film-aggregate-resolver.js`, `film-aggregate-route.js`, `film-readiness.js`, `film-readiness-reader.js`, `film-readiness-binding.js` and `film-readiness-composition.js`: exactly one, the localization statement |
| The readiness (stage 5) does not read the stored dimensions it supersedes | `readFilmReadiness` derives from the aggregate body and the prediction domain's own tables (`prediction_pointer`, the fingerprint rows of the prediction domain, the active profile, the marker); the table above shows no `film_dimension` read for `fingerprint` or `prediction`. The stored `fingerprint`/`prediction`/`metadata` dimension rows that stage 6 may delete are therefore **not consumed by the route** |
| The route has one consumer | the owner, through the Access-protected path; no public consumer, no admin page, no MCP tool, no Scheduled Task calls it (`tests/film-aggregate.mjs`: one dispatch, one handler registration, no other importer; the bundle holds the path string once in the router) |
| The route writes nothing | `tests/film-aggregate-route-audit.mjs` and `tests/get-write-audit.mjs` ([read side effects](../../reference/api/read-side-effects.md#filmaggregatev1-adr-0216-registered-by-the-air-648-activation-pr)) |

## What this does not establish

- It describes the **code of the activation PR**. Until that PR is merged and deployed under the owner's activation GO the route does not exist in production, so before that no consumer exists; after it, the consumer inventory above is the claim to re-read against the **deployed** version.
- The other readers of `film_dimension` in the Worker (`src/catalog-d1.js`, `src/canonical-catalog-reader.js`, the admin health view, the localization reconciler) are unchanged by this PR; their inventory remains the [offline evidence](air-666-dimension-retirement-offline-2026-11-26.md#consumer-inventory-source-read-not-live-proof).
- No production count, marker or row was read. A retirement still needs its own owner GO, the exact allowlist and the live consumer verification.

## Addendum after the route activation

The route was activated afterwards ([acceptance evidence](air-648-activation-acceptance-2026-11-28.md)). That is the **route activation** only: the proof above remains offline, no public consumer is switched and nothing was retired. Stage 6 must still check the live deployed version for `film_dimension` consumers before any production retirement; this addendum is not a retirement GO and not a consumer switch.
