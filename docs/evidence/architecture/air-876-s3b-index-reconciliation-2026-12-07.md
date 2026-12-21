# AIR-876 S3b: index-only reconciliation and the full parity report (offline evidence)

7 December 2026, offline on the sqlite3-CLI D1 stand-in over the real migration chain (through the deployed 0060 tables and the
current head, plus a pre-0060 v59 fixture and a partial-schema fixture). No production read or write, no Worker, R2 or Cloudflare
access, no schema apply, flag, Task, backfill or activation. The shipped search-index maintenance gate stays closed
(`FILM_SEARCH_INDEX_MAINTENANCE=false`); the active path ran only behind the offline test slot
(`tests/film-search-index-offline-mode.mjs`), exactly as the S3 writer slices do.

## What was delivered

The existing bounded reconciler (`src/film-localization-reconciler.js`) extended, with no new queue, authority, route or operator
workflow, and no change to the `fixed_order/v1` title policy:

- **Index-only outcome.** With the gate open and both 0060 tables present, the expected unit (the shared planner
  `planFilmSearchIndexUnit` over the authoritative title resolution, never the stored projection alone) is compared exactly with the
  stored unit — term rows and sort row, extra rows included. A healthy projection with a missing, stale or extra term/sort is planned
  and applied as its own fenced outcome; a held projection (owner conflict, protected row, owner projection without an input,
  unpreservable legacy candidate) is repaired index-only where the authority resolution determines the unit. Conflicting owner values
  are never indexed as a title and never elected; `title_missing` and `title_conflict` stay distinct. No owner or reviewed source fact
  changes, and an index-only write never touches the `localization` dimension row.
- **Intent version 2, version 1 untouched.** A write with the index assessed binds the exact index pre/post-image in the digest
  (combined projection+index, or index-only with equal projection images, `null` allowed on both sides). Version 1 intents keep their
  exact digest, request id and write/restore/recovery paths, so AIR-663/AIR-664 artifacts remain resumable and restorable. The batch
  re-asserts the dimension pre-image, the owner-review token, the Film revision CAS and the exact index pre-image (term count, every
  expected term present, sort row), replaces the unit through the shared builder's statements before the revision bump, and asserts the
  exact post-image — atomically with the receipt tail. Readback, replay, lost-reply recovery and restore prove the index images too.
- **Full parity report.** `diagnoseFilmSearchParity` is the read-only, keyset-resumable, query-counted census over every admitted
  Film (member or not), with the diagnosis pin contract. `zeroDifferences` only on a complete, pin-stable walk with no stale,
  unavailable or orphan range; a skipped or unavailable range is never zero. While the gate is closed (`schemaState:'dark'`) or the
  tables are absent (`'absent'`) nothing is examined and zero is never claimed; a partial schema refuses
  `film_search_index_schema_inconsistent`. Still dormant: no route, MCP tool, cron, Workflow or script calls the new entries.

## Evidence

`tests/film-localization-reconciler-index.mjs` (core), on the real chain:

- healthy projection + missing index, stale title rows, one extra term row, missing sort row, wrong sort key — each is `index_stale`,
  repaired exactly (`filmSearchIndexReadback` `exact`), and a second pass is `noop` only at full parity;
- combined projection+index write in one intent, one revision bump, one applied receipt;
- owner conflict (index repaired with no winner, conflicting values absent from the terms, sort by the original fallback; exact index
  under a held projection stays `held`, writes nothing), title missing (the unnamed sort row is the whole unit), original-only title;
- original + alias + `merged_title`/`merged_owner_candidate` provenance: a lost alias term is restored and a rebuild from authority
  reproduces the unit exactly;
- races: revision moved, stored unit moved under the same revision, owner generation/value moved, redirect appeared — each refuses
  with nothing written; a late fence loss inside the commit batch rolls the projection and the index back together;
- lost reply on an index write (recovered `applied` with `indexIsPostImage`, resume never double-writes), restore to the exact empty
  pre-image with the dimension row untouched, second restore refused, tampered/missing index images refused before any write;
- a hand-built version 1 intent validates, resumes and applies projection-only under the open gate;
- parity: a six-Film catalog (exact, missing, extra-row, held-conflict-exact, redirect orphan, untitled) walked under a small counted
  budget — 3 invocations, 57+56+46 D1 queries at a budget of 80, at most 23 queries per Film, ranges summing to the whole catalog
  exactly once; after repair by the reconciler itself (and the orphan rows removed) a full walk reports `zeroDifferences` with the
  held film counted; an unprovable owner read is `unavailable` and blocks zero;
- dark compatibility: on the pre-0060 v59 fixture the legacy path runs byte-for-byte (version 1 intents) and parity answers
  `absent` with no zero; on a partial schema (sort table dropped) parity refuses, a dry run lists the Film `unavailable` with
  `film_search_index_schema_inconsistent`, and the apply pass fails closed writing nothing.

Neighboring suites re-run green on the same tree: `tests/film-localization-reconciler.mjs` (AIR-663/AIR-683, gate closed: counted
diagnosis unchanged at at most 14 queries per Film), `tests/film-localization-repair.mjs` (AIR-664),
`tests/film-search-writer-inventory.mjs` (inventory closed, no new literal index write outside the builder) and
`tests/film-search-index-dark-gate.mjs`; `npm run build` passes with the reconciler scope preamble extended. One test-only quoting
fix (`kind="film"` to `kind='film'` in `tests/canonical-producer-driver.mjs`, semantics-identical everywhere) is included: the
double-quoted form fails on this machine's Homebrew sqlite (no DQS fallback), proven identical on a clean `origin/main` worktree.

A full local `test:all` does **not** complete on this machine and no pass is claimed for it: the runner aborts at the first failure,
`tests/canonical-producer-ledger.mjs` (`identity_restarts` undefined where 1 is expected), which fails identically, alone and in the
suite, on a clean detached `origin/main` worktree — a proven pre-existing local failure outside this diff (578 files after it were
not started locally). Exact-head CI remains the authority for the full suite; the delivery below was made by a GitHub API commit of
exactly the locally tested bytes for that reason, disclosed in the PR body.

## Limits

- All measurements are local SQLite stand-in figures (notably the parity bound trace above), order-of-magnitude only: no D1 latency or
  `rows_written` claim is made, and no write-count ceiling is derived from them. The live catalog size and alias distribution are the
  S4 activation measurements, not read here.
- The parity walk is a census of observations at the time each Film was read (with start/end pins), not a global snapshot.
- This slice activates nothing: schema apply (0060 already deployed), the gated backfill (S4), route activation and every production
  write remain separate owner-authorized steps. A code rollback does not revert index rows a repair already wrote; the next parity
  walk or restore path sees them as the stored unit.

Documentation: `docs/reference/domain/film-search.md`, `docs/runbooks/film-localization-reconciliation.md`,
`docs/reference/data/d1-schema.md`, `docs/architecture/film-person-lifecycle.md`.

## Addendum after the independent-review HOLD (same day)

The first exact-head CI caught two stale inert-delivery importer pins (updated for the S3b reconciler). The independent review
then held the PR on four contract gaps, fixed in place without new architecture or production action:

1. **Version 1 bypass closed.** Under active maintenance with both tables present, a new v1 apply effect is refused typed
   (`localization_intent_superseded`, settled `not_applied` — the caller replans a version 2 intent) and a v1 restore is refused
   before any receipt (`localization_restore_index_unproven`); a partial schema refuses seeded `film_search_index_schema_inconsistent`.
   Gate closed or tables absent keeps the exact legacy behaviour; an already-applied v1 receipt still replays/recoveries
   idempotently. Regression-tested for present, partial and toggled-gate cases, including a title-changing projection.
2. **AIR-664 caller narrowed.** `film-localization-repair.js` now classifies every version 2 intent `unavailable`
   (`localization_intent_v2_out_of_scope`) at derive, acceptance (applied/restored/open) and restore-proof time — never eligible,
   never applied on row evidence alone — with caller-level regressions for index-only, held+index and combined candidates through
   the real tool handler, plus the gate-closed v1 eligible path unchanged.
3. **Parity budget enforced.** The parity call now runs behind the existing hard counting meter: `d1Queries` never exceeds the stated
   limit (opening/closing pins and schema reads included), a mid-unit cut is not counted and its cursor does not advance, and a
   no-progress budget is the typed refusal `failure:'d1_query_budget'`, distinct from per-Film domain unavailability. Tested at
   budgets 1/5/12/20/25/40, at one-query-short of a full walk, and by resumed completion.
4. **Missing-parent orphans proved.** Two additional bounded, resumable orphan dimensions (sort-key and term-key keyset pages with
   per-page Film primary-key existence probes) join the Film walk; `zeroDifferences` requires all three dimensions complete from
   their first keys. Tested with foreign-key-off fixtures (sort-only, term-only and both-table orphans) blocking zero, then clean.

The branch was also refreshed against current `main` (one `build.mjs` bundle-line conflict resolved by keeping both sides, re-verified
by `npm run build`). The local full-suite limitation above is unchanged and still disclosed; exact-head CI remains the authority.
