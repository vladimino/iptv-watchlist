# AIR-936: Admin Film search and detail over the shared canonical read contract

16 Dec 2026, offline on `main` `608014c4`. No production read or write, no flag, no Access or Task change, no migration, no external call. This report is historical and describes only the pinned code. The maintained contract is the [admin API](../../reference/api/admin.md#canonical-film-search-and-detail).

## Scope

[ADR 0243](../../adr/0243-canonical-film-search-and-read-contract.md) decisions 5 to 10, slice S8: the owner Admin free-text and id Film lookup and the Film detail read the shared canonical reader, identity verdict and display-title responsibility instead of `AdminQuery.searchFilms` over the pinned programme snapshot. Queues, health, limbo, the Person group and every owner review action keep their existing contract. The delivery is consumer wiring only: the snapshot routes are unchanged and the page consumes the canonical routes only behind the client constant `ADMIN_CANONICAL_CONSUMER_ENABLED` (shipped `false`) together with `?search=canonical`, so the production consumer switch and the owner visual acceptance stay separate steps and the rollback is setting the constant back to `false`.

## Inventory of the paths this replaces

| Path | Before | After (dark, behind the consumer constant) |
| --- | --- | --- |
| Admin free-text and id Film search | `AdminQuery.searchFilms` over `adminLoadSnapshot` records (`GET /api/admin/films?q=`) | `GET /api/admin/film-search` calls `FilmSearchReader.filmSearchResponse`; no snapshot load |
| Admin Film detail and navigation id | record id from the snapshot (`film:<storedId>`) | `GET /api/admin/film-id/<segment>` calls `FilmDetailRoute.filmDetailVerdict`; the link id is the canonical `film.id` |
| Admin display title of a search row and the detail heading | `adminFilmRecord` projection (`preferred`) | the shared `displayTitles` output (`title`, `titleState`, typed conflict) |
| Owner review record and actions of a published Film | snapshot record | unchanged; attached to the canonical detail through the verdict's trusted claims |
| Quality queues, query combined with a queue, overview, health, limbo, Person search and detail | pinned snapshot | unchanged |

## Method and results

Real migration chain over an opened Film/Person marker on the sqlite D1 stand-in, the real reader, detail route and read model, `src/admin/read.js` in a bare context (`tests/admin-canonical-search.mjs`, fixture in `tests/support/admin-canonical-fixture.mjs`), and the page client against the same routes (`tests/admin-canonical-client.mjs`).

- A Film with no membership, no show and no rating is found by canonical title, alias and original title, by a typed TMDB id, and by browse; the Admin body equals the shared reader body for the same request (the per-request work accounting aside).
- Browse with a page size of 7 reaches every one of the 35 corpus Films exactly once through the opaque cursor.
- A contested id is a typed `conflict` or `unverified` verdict with the resolver reason code. The serialized answer contains neither competing Film id.
- Search made 0 snapshot loads in every case, including the held, unavailable-capability and invalid-request cases. The stand-in recorded 0 rows written across all requests.
- A held authority is a typed 503 for search and detail, never an empty list and never a snapshot fallback. A moved generation and a cursor from another query are typed 409 or 400.
- Detail: a legacy TMDB spelling and the canonical `film:` id reach one Film and one display title; aliases come from the same canonical read the verdict already makes (captured, not read twice); a missing title is typed `title_missing`; a Film outside the published programme answers `review.state: not_in_snapshot`; a snapshot failure leaves the verdict intact with `review.state: unavailable`.
- Existing regression: `tests/admin-read-api.mjs`, `tests/admin-shell.mjs` and the GET/HEAD audit pass unchanged.

## Visual QA (local browser, synthetic fixture, no screenshots saved)

Headless Chromium against the built page bundle with the real routes behind it, at 1280x900 and 390x844. Result list, typed verdict row, canonical detail of a Film outside the programme, and canonical detail above the review record of a published Film all render; text is readable and wraps at 390px with no horizontal overflow. The page without the parameter, or with the constant off, renders no canonical element. Console errors were only 404s for assets the harness does not serve.

## Limits

- Not measured: D1 performance of the live search. The per-class D1 work remains the acceptance of the shared route activation, not of this consumer.
- Person search, quality queues and the query-plus-queue combination still read the snapshot by design.
- Not performed, and needing their own owner decision: making the canonical path the page default, owner visual acceptance on production data, and retiring the snapshot search code.

## Review follow-up (same PR)

- Activation boundary: `ADMIN_CANONICAL_CONSUMER_ENABLED=false` in `src/admin/client.js`; tests flip it in a loaded copy. Activation and rollback are that one constant.
- Traversal: browse, relevance/alphabetical, cursor ownership by query and sort, empty-continuation group, dedup by `film.id`, fail-closed envelope (`tests/admin-canonical-client.mjs`).
- Independence: cold overview 503, Person 409/503 and moved pins mark only their group (`view.partial`); canonical results and detail stay.
- Review overlay: single snapshot candidate by trusted claim, identity resolved to the same `film.id`, held-pin equality and closing fence (`tests/admin-canonical-search.mjs`).
- Title: canonical title is the primary heading; snapshot title separately labelled; original only as labelled `title_missing` fallback.

## Second review follow-up and rendered QA

- Terminal continuation: an empty first page with a continuation reads "search continues"; an empty exhausted traversal reads "no match, traversal complete", the press-More instruction is replaced, and the sort control stays in both states. `tests/admin-canonical-page.mjs` drives the real page script through its render and event handlers (empty first and terminal pages, rows after an empty page, repeated Film, query change and sort change while More is pending, exhaustion).
- Identity read-set: the detail verdict's own resolution is retained internally (not on the public body) and, with the resolution that proves the review subject, re-fenced with the existing resolver fence at the overlay closing boundary, before the Film/Person marker check. `tests/admin-canonical-search.mjs` interleaves, on the real schema, a claim moved while the snapshot is read, a claim moved after the subject resolution, and a generation change (held then open) before the snapshot is acquired; each withdraws the overlay with a typed reason, keeps the canonical verdict and exposes no review record.
- Rendered QA (headless Chromium, local harness over the offline fixture with the consumer constant flipped in the served copy only; no screenshots saved or committed), 1280x900 and 390x844, horizontal overflow 0 and no page errors in every case: empty continuation and terminal states with the sort control present; sort change updates the URL; member detail shows the canonical title as the heading with "Original", aliases and ids, and the snapshot record under its own labelled section with the snapshot title; a Film without a canonical title shows "no title" (no original fallback because none exists); a conflicting identity shows only its reason with no competing id; a Film outside the programme shows the canonical reading and the outside-programme note.
- Activation remains the consumer constant `ADMIN_CANONICAL_CONSUMER_ENABLED` (shipped `false`); the URL parameter alone activates nothing, and rollback is that constant.

## Owner actions on a canonical card

- The title command keeps its snapshot subject (`data-film-id` is the review record's id, the existing endpoint, guards, version and idempotency are unchanged). The verified canonical navigation identity (canonical Film, the id the URL asked for, redirect lineage) is carried separately on the card (`data-canonical-id`, `data-nav-ids`) and is the only extra input the readback correlation accepts; a readback proves the card only when the same canonical Film is proven by the read, so another Film's detail never paints the command's result.
- The metadata section is bound to the proven canonical Film (`film.id`, the D1 id its API requires); the snapshot page without a canonical detail keeps the record id.
- `tests/admin-canonical-actions.mjs` (real page script, real Admin routes over the real schema, distinct canonical `film:m1` and snapshot `film:heatlid` ids, nothing posted): canonical, legacy typed (`tmdb_949`) and redirected (`film:old`) URLs; unlanded unknown outcome stays retryable and pending, landed success is reported on its own card and released, another canonical Film and an overlay refusal paint nothing, navigation away or another record's card never recognises the command, and the metadata target.
