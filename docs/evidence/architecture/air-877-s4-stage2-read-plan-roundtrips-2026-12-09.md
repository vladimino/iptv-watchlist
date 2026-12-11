# AIR-877 S4 stage 2: fewer round trips on the reconciler read/plan path (offline)

Date: 2026-12-09. Card: [AIR-877](https://trello.com/c/2VbBwzmE). Scope: Controller disposition D on the card, an engineering optimization of the accepted S4 contract; no new architecture, flag, schema, writer or production access. Production Stage 2 stayed on HOLD at cursor `film:1Ys6` (87 Films examined, 0 writes) and no live call was made for this change.

## Problem

The first parity pages ran 12-14 Films per call, not 36: the 20 s soft wall-time budget bound, not the 1,000-query meter (324-377 of 1,000). Each Film cost about 22 statements, each its own binding round trip, which is the dominant cost per call.

## What was measured (offline)

`scripts/film-search-parity-profile.mjs` runs the real walk on real SQLite over the real migration chain and counts, separately, D1 statements and binding round trips (every `first`/`all`/`run` is one, a `db.batch` of N statements is one) plus the dependency depth from a virtual clock. It is a model of "how many round trips the algorithm needs", **not** production throughput. Before = `origin/main` at `59c6b28`.

| Shape (per Film, minus the empty-catalog overhead) | Statements before → after | Round trips before → after |
| --- | --- | --- |
| plain Film, automatic source, empty index | 22 → 12 | 22 → 6 |
| healthy Film, exact index | 24 → 14 | 24 → 8 |
| owner decision, 1 owner row | 22 → 12 | 22 → 6 |
| owner conflict (held) | 22 → 12 | 22 → 6 |
| apply page, one stale Film written | 77 → 57 | 55 → 23 |
| `recoverLocalizationReconcile`, one recorded intent | 13 → 8 | 13 → 4 |

The healthy rows include one existence probe per 50 index keys of the two orphan walks. The D1 meter counts a `db.batch` once, as [Cloudflare documents](https://developers.cloudflare.com/d1/platform/limits/) for the per-invocation query limit, so the meter reading per Film falls from about 22 to 6.

## Where the reduction comes from (per stage)

| Stage | Before | After |
| --- | --- | --- |
| Film snapshot | 10 reads plus the metadata provenance control read | `readLocalizationSnapshot`: the five rows the plan actually consumes (Film, redirect, revision, localization dimension, source rows) in one batch. The plan, the resolver inputs and the intent digest never read the identity or metadata dimension, metadata, sync, watchlist, trusted TMDB ids or provenance. |
| Index assessment | schema state (3 statements), original title, aliases, dimension, sources re-read, stored terms and sort | schema state in one statement, then one batch for aliases and both stored index tables; original title, dimension and sources are handed over from the snapshot of the same unit (`facts`) |
| Owner evidence | marker, redirect closure, owner rows (3 sequential) | unchanged: its three reads depend on each other and carry the typed refusals |
| Commit/readback/recovery reads | full snapshot each time | the same narrow snapshot |

Nothing is carried between Films or pages; the apply batch still asserts the pre-image, the revision and the owner proof.

## What was deliberately not done

- `filmSearchIndexSchemaState` keeps its audited three-statement form for the Film writers and the Letterboxd claim operator (its allow-list rejected a union statement; caught by `tests/letterboxd-claim-historical-production.mjs`). Only the reconciler uses `filmSearchIndexSchemaStateOnce`; both are pinned equal in every schema state.
- `DIAGNOSE_BUDGET_DEFAULT_MS/MAX` is untouched (shared with AIR-683); no option B. The apply path has no soft wall-time budget; its reduction is the 55 → 23 round trips above.
- Statements per Film remain 12 (was 22); the gain is mostly round trips. No 3× wall-clock claim: the wall-clock effect has to be measured on production after delivery.
- `PARITY_FIRST_FILM_ESTIMATE` 28 → 16 (an efficiency reserve only; the enforced meter still cuts mid-Film and never counts a cut Film).

## Tests

New `tests/film-search-parity-roundtrips.mjs`: plan, inputs, index rows and tier equal an independent reference built from the full snapshot and the unmodified planner over eight Film shapes (stale, noop, index-only, aliases, extra row, owner, owner conflict, redirect); narrow snapshot equals the full one; per Film exactly 12 statements in 6 round trips; one-statement schema state equals the three-statement one for present, inconsistent and absent; typed refusal unchanged; batch helper with and without `db.batch`. Existing budget tests were re-tuned only in their numeric limits (the cut points moved with the lower counts), and their fault hooks now also see batched reads (`onBatch`), the parity, recovery, restore and receipt assertions are unchanged. `npm run test:all` green (core, then non-functional with `--jobs 3`).

## Continuation (Controller)

After merge and green CI/CD the Controller decides compatibility with the existing GO. Reader semantics are unchanged (same classification and ranges), but the walk's algorithm version changed: a full baseline under identical pins is expected to start from the first key, then the bounded apply, the final parity and the accounting. No live call was made by the Executor for this change.
