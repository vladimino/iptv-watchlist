# AIR-879 S6: canonical detail route contract (dark) — offline evidence, 2026-12-08

Scope: [ADR 0243](../../adr/0243-canonical-film-search-and-read-contract.md) decisions 5, 7, 8 and 10, slice S6
([AIR-879](https://trello.com/c/fq8OS7A9)). The deliverable is the dark contract in `src/film-detail-route.js` specified in
[Film search](../reference/domain/film-search.md#canonical-detail-route-contract-air-879-s6-dark-not-reachable): it is not wired
to any route, imports nothing new into the bundle, and changes no live behaviour. Registration and any consumer emitting
`/film/<film.id>` remain a separately approved activation slice (decision 8).

## Fixture (synthetic, full migration chain, sqlite stand-in)

`tests/film-detail-route.mjs` seeds canonical Films, claims, `film_redirect` chains and a retirement-ledger decision on the
real schema (marker `d1/open`) and proves, through the real `resolveFilmIdentity` and the injected/real `displayTitles`:

- **One Film, every spelling.** `tmdb_603`, `tmdb%5F603`, the bare Letterboxd id, `film:tmdb:603`, `film%3Atmdb%3A603` and the
  retired redirect id `film:old:603` (raw and percent-encoded) all answer the same survivor `film:tmdb:603` and the one
  canonical permalink `/film/film%3Atmdb%3A603`; `tmdb_tv:88` (raw and encoded) and its Letterboxd id answer their TV Film.
  The permalink parses back to the same typed id.
- **Status tables.** Both ADR decision 5 tables are pinned whole (all nine verdicts, HTML and API); integrated fixtures reach
  `found`, `redirected`, `absent`, `retired` (410/410), `conflict` (409/409, reason only — the competing Film id appears
  nowhere in the verdict), `unverified` (409/409), `cycle` (409/409), `invalid` (API 400 / HTML 404, decided before any read)
  and `unavailable` under a held authority (API 503 / HTML 200 shell).
- **Redirects.** Depth 8 resolves `redirected` with the full chain; depth 9 is the typed `cycle`/`identity_fanout`; a two-node
  cycle is `cycle`/`redirect_cycle` and names no survivor.
- **Negatives.** A pending Discovery observation row and a `letterboxd_slug` claim answer `absent` through the bare-id lookup
  only — no slug lookup, no inferred slug, no permalink; a malformed spelling (`tmdb_0`, `tmdb:603`, a literal slash, a bad
  percent escape, a 201-char `film:` value) is `invalid` without calling the identity read.
- **Display.** `resolved` carries the canonical title; `title_conflict` keeps its candidates and chooses no lower tier;
  `title_missing` invents no title (also through the real default title read); a failing title read is a typed `unavailable`
  display with the identity verdict intact.
- **Return flow.** For legacy and canonical spellings with `?return=<home target>`, the segment is extracted from the pathname
  only, the verdict is unchanged, the `return` value survives byte-identical, and the verdict carries no redirect instruction.
- **Read only / inert.** The database file is byte-identical after every verdict kind; a scan proves no Worker route, browser
  script, Admin page or build asset imports the module, `src/worker.js` registers nothing, and the source holds no write
  statement or external/object-storage call.

## Runs on this tree (focused battery, local sqlite with DQS)

`tests/film-detail-route.mjs` and the inventory tests it touches (`film-aggregate-resolver`, `film-aggregate`,
`canonical-read-model`, `canonical-catalog-reader`, `film-search`, `film-search-reader`,
`migration-0060-film-search-index`, `get-write-audit`) pass locally. The pre-push hook's recorded `test:all` on the exact
committed tree and exact-head CI remain the delivery gates; no production read or write was taken for this slice, and no
D1 performance claim is made.
