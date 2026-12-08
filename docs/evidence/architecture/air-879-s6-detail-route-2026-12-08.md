# AIR-879 S6: canonical detail route contract (dark) — offline evidence, 2026-12-08

Scope: [ADR 0243](../../adr/0243-canonical-film-search-and-read-contract.md) decisions 5, 7, 8 and 10, slice S6
([AIR-879](https://trello.com/c/fq8OS7A9)). The deliverable is the dark contract in `src/film-detail-route.js` specified in
[Film search](../../reference/domain/film-search.md#canonical-detail-route-contract-air-879-s6-dark-not-reachable): it is not wired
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

## Old order vs new verdict parity (ADR 0243 decision 5)

The fixture also runs the **live** document route (`filmDocumentStatus`, the member-first order of `src/worker.js`) through the
real Worker bundle on the same seeded database — a D1-published generation (members, trusted/pending TMDB owners) plus matching
Discovery admissions — and captures its actual HTML status next to the new verdict for the equivalent segment. Statuses that
agree are parity even where the deciding mechanism differs; every disagreeing row is a named divergence below, and the test
asserts the divergence set whole so no new divergence can enter silently. This table is the decision-5 proof: old order against
new verdicts, every divergence listed for the reviewer.

| Case | Old HTML | New verdict | New HTML | Basis |
| --- | --- | --- | --- | --- |
| member-lid (`heat-1995`) | 200 | `found` | 200 | parity |
| member-watchlist-tmdb (`tmdb_556`) | 200 | `found` | 200 | parity |
| member-no-canonical (`tmdb_555`) | 200 | `absent` | 404 | **divergence**: status is decided by the canonical identity verdict, not by membership of a published document (decision 5); reachable only in the document-era state of a member id with no canonical Film |
| single-owner (`tmdb_777`) | 200 | `found` | 200 | parity (owner step vs canonical claim) |
| multiple-owners (`tmdb_888`) | 409 | `found` | 200 | **divergence, explicitly accepted** (decision 5 owner-visible consequence): two published owners of one TMDB id are a document property; the unique trusted index makes two canonical owners impossible, so the duplicate becomes a data-health observation |
| weak-link (`tmdb_889`, pending link) | 404 | `absent` | 404 | parity |
| catalog-found (`tmdb_7`) | 200 | `found` | 200 | parity |
| catalog-retired (`tmdb_8`, superseded admission + retired claim) | 410 | `retired` | 410 | parity |
| catalog-conflict (`tmdb_11`) | 409 | `conflict` | 409 | parity (mechanisms differ; neither exposes competing ids) |
| catalog-absent (`tmdb_999`) | 404 | `absent` | 404 | parity |
| nonmember-lid (`directlid`, canonical Film exists) | 404 | `found` | 200 | **divergence**: the old document rule answers 404 for any non-member non-TMDB id; the canonical link resolves by identity verdict (decision 5), so a verified Letterboxd id of an admitted Film is a working permalink as addressed |
| malformed-tmdb (`tmdb_0`) | 404 | `invalid` | 404 (API 400, as the old API twin) | parity |
| canonical-film-spelling (`film%3Atmdb%3A603`) | 404 | `found` | 200 | **divergence by design**: the accepted `film:<id>` grammar (colon literal or percent-encoded) is an S6 compatibility addition (decision 5); no legacy spelling changes meaning |
| canonical-tv-spelling (`tmdb_tv:88`) | 404 | `found` | 200 | **divergence by design**: the TV form joins the accepted route grammars with this slice (decision 5 compatibility) |
| closed-catalog (`tmdb_889`, Film/Person not open) | 200 | `unavailable` | 200 | parity: the shell (nothing proven absent) |
| closed-nonmember-lid (`blablabla`, Film/Person not open) | 404 | `unavailable` | 200 | **divergence**: the old order proves non-membership from a complete published read and answers 404 while the catalog is unreadable; the canonical contract answers the typed `unavailable` shell, because absence is reported only by the owning domain's complete identity read (decisions 5 and 6) |
| generation-down (`blablabla`, unreadable generation) | 200 | `unavailable` | 200 | parity: unknown is never absence |

The same fixture exercises the shared display read for real (seeded owner evidence, no injected stub): one owner title answers
`resolved`/`owner` under `tmdb_603`, the bare Letterboxd id and `film:tmdb:603` (raw and encoded) alike, and two conflicting
owner titles answer `title_conflict` with both candidates and no elected title under the legacy and canonical spellings alike.

## Runs on this tree

Focused battery green on the merged tree: `tests/film-detail-route.mjs` (the parity table and real display read included), the
inventory tests the new module touches, documentation-governance checks, and `npm run build` (the built bundle contains zero
mentions of the module). The full local `test:all` was **not** recorded green: it stopped at `canonical-producer-ledger.mjs`,
which fails identically alone on a clean `origin/main` tree in this local sqlite environment (197 files `ok` before the stop;
the remainder was never started locally). That proven pre-existing failure is why delivery is an API commit whose tree SHAs are
asserted equal to the locally tested trees. Exact-head CI on the final HEAD (all three test shards plus the documentation
governance check) is the gate for the locally unrun remainder; no production read or write was taken for this slice, and no D1
performance claim is made.
