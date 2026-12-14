# Canonical Film search and detail: read-contract rollout (AIR-934, offline)

Status: **prepared, not authorized.** This page is the exact offline rollout for
[AIR-934](https://trello.com/c/NESBAkyX) (ADR 0243 decisions 5, 8 and 10, slices S5c and S6b).
It registers nothing, flips nothing and measures nothing. Merging it does not activate a route:
the Worker still does not import `src/film-search-reader.js` or `src/film-detail-route.js`.
Main ([AIR-935](https://trello.com/c/QjnkoWUB)) and Admin ([AIR-936](https://trello.com/c/JbaMmIU0))
stay dark until this card's serving acceptance, and they are not switched by any operation below.
[AIR-937](https://trello.com/c/vNY1z8kR) (programme, Watchlist and Finds title surfaces) is a
different consumer and is not a precondition or a side effect of this rollout.

Prepared against `main` `3d013d675b96aa3e2f3fcb5322ed5427132539b4` (14 Dec 2026). The dated
proposal is [AIR-934 read rollout](../evidence/architecture/air-934-read-rollout-2026-12-14.md).
Live pins (schema version, authority generations, deployed Worker) are read on the day of a GO,
not from this page.

## What is already delivered

| Gate | Where it stands |
| --- | --- |
| Writer inventory, including unified admission, owner apply/revoke/conflict, both merge writers and localization | Closed permanent test `tests/film-search-writer-inventory.mjs`. Maintenance follows schema state only (`filmSearchIndexSchemaState`); there is no flag. This rollout does not reopen the inventory or repeat writer measurement |
| S4 zero parity and maintenance continuity | [AIR-877](https://trello.com/c/2VbBwzmE) Done. Freshness after that report is the inventory writers, not another parity pass. Repeat parity only if a later read shows real drift |
| Dark search reader | `src/film-search-reader.js`, `film-search/1`, `tests/film-search-reader.mjs` on the 0060 schema. `workBound` 200 and `setMax` 500 stay. No route emits a permalink |
| Dark detail contract | `src/film-detail-route.js`, `film-detail/1`, `tests/film-detail-route.mjs`. Legacy spellings, redirect, cycle, return query and the decision 5 status tables are proved offline. No consumer emits `/film/<film.id>` |
| R1 / R2 functional readiness | [AIR-899](https://trello.com/c/dBmAI1Jw) Done. R2 attempt 7 proved ordered parity for eight classes. Per-class driver, probe, hydration, empty-continuation and latency counters from that run were not retained and are **operation B** below. Do not repeat the export, the rebuild or the exhaustive oracle replay to recover them |

## Two operations, one rollout

The mechanisms differ, so they are separate owner GOs. Neither is granted by this page.
UI cutover is a third thing and is out of this card.

### Operation A — register the read surfaces (code deploy)

One reviewed commit, after its own owner GO, and only that:

1. `GET /api/catalog/search` calls `filmSearchResponse` and nothing else. Query string is the existing request (`q`, `sort`, `direction`, `limit`, `cursor`, the available filters). No admission, enrichment, repair or external fetch.
2. The existing HTML document `/film/<segment>` and the API twin `/api/catalog/film/<segment>` answer through `filmDetailVerdict` for every spelling the dark contract already accepts (`tmdb_<n>`, `tmdb_tv:<n>` colon or percent-encoded, bare Letterboxd id, `film:<id>` colon or percent-encoded, redirect ids). The `return` query is not read by the verdict. Status codes stay the decision 5 tables (`FILM_DETAIL_HTML_STATUS`, `FILM_DETAIL_API_STATUS`).
3. The same commit adds the new GET samples to `tests/get-write-audit.mjs` with **no** baseline write entry, and updates [read side effects](../reference/api/read-side-effects.md) and [catalog](../reference/api/catalog.md) to the registered routes.
4. No Main grid, Admin free-text search, programme, Finds, Watchlist or other consumer starts emitting `/film/<film.id>`. `deps.permalink` stays unset. Link emission waits until the deployed route has passed the compatibility fixture on that deploy.

Preconditions, all read on that day: inventory test green on the commit; both 0060 tables present; Film/Person authority open for a search smoke (a held marker must return typed `503` / search `unavailable`, never an empty list); the GO names the deployed predecessor SHA and the schema version it expects. Schema apply, backfill, flags, Tasks, Access and domain-capability changes are not part of A.

Rollback of A is a revert of that commit and a redeploy. The index rows, authority markers and every other stored fact stay. The previous `/film/<id>` and `/api/catalog/film/<tmdbId>` handlers return. There is no temporary flag to dispose: this plan introduces none. A code rollback does not undo data.

Stop A before or during the smoke if a GET writes, an external host is called, a held or conflict verdict comes back as an empty list, a cursor repeats or drops a Film on unchanged data, or any consumer emits a canonical permalink in the same deploy.

### Operation B — bounded serving measurement (read)

Mandatory before Main and Admin (ADR 0243 decision 10, 14 Dec 2026 amendment). It is not a second R2.

Use the existing dark reader (`searchFilms`) through the existing R2 harness entry, against D1, for the same eight representative classes attempt 7 already exhausted. Record, per class and per page: plan (`relevance`, `walk`, `set:…`), raw `driverRows` versus the set plan, probe and hydration statements and rows inside `work`, empty continuations (`work.empty` with `next`), `latencyMs`, and provider `rows_read` / `rows_written` / duration where the connector returns them. `rows_written` must be 0 on every response. Stop on a nonzero write, a missing meta field, a class whose driver work grows with catalog size rather than with the page and the class, or a request storm (more than one in-flight page, retries, or a class rerun that is not in the GO).

Do not change `workBound` or `setMax`. Do not add a cap, a queue or a materialized ranking. Do not rebuild the index and do not walk classes beyond the eight. A shadow database is allowed only when the GO names its create, the read binding and its deletion; production D1 then stays unread by the harness. A direct production read is allowed only when the GO names D1 `iptv` (`3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb`) and a row/time budget. Either binding is one actor, one run, no second client.

Readback: sanitized counts and plan words only (no titles, aliases or film ids) in a dated evidence page, plus an explicit disposition that W200 and setMax 500 stay or that a later reviewed change is required. That page is the performance acceptance. It is not produced by this preparation.

Rollback of B: stop sending statements; drop a shadow the GO created; production rows are unchanged because the reader only selects.

## What this rollout refuses

A new flag, queue, authority, result cap or second title resolver. A UI switch in the same deploy as A. A repeat of S4 parity or of R2 ordered parity without a named drift. Production sync, migration, backfill, model calls, Tasks or Access changes. Treating synthetic SQLite timings as the operation B evidence.

## Acceptance still outside this page

Operation A smoke (bounded L0/L1, the GO names the films and the cursors) and operation B evidence, then independent review of those results. Owner or delegated technical readback of the approved scope. Only then may AIR-935 and AIR-936 start their own consumer GOs. No canonical link is emitted before the deployed route proof.
