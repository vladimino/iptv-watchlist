# AIR-910 baseline CLI and HTTP consumers

Read-only census on `main` `695e9fa5` (2026-12-15). No production call, no import, no flag read.

## CLI commands versus Admin

| Function | CLI `scripts/letterboxd-baseline-import.mjs` | Admin ZIP |
| --- | --- | --- |
| Offline plan from ZIP plus snapshot or catalog dir and a D1 view-index export | `plan` | No. Preview matches the live catalog inside the request |
| Title/year unique inferred match | `--include-inferred` | No. Non-accepted matches stay in the identity hold, not in the facts chunk |
| TMDB search file that can set `admit` for a movie missing from the catalog | `--tmdb-results` | No |
| Dry-run outcomes | `validate` → `POST /api/letterboxd/baseline/validate` | Preview is read-only and does not call `commitBaselineChunk` |
| Fact commit | `commit` → `POST /api/letterboxd/baseline/commit` with service-token headers when set | Second confirmed request calls `commitBaselineChunk` in process, session cookie, no service token. Items from `baselineItem` have no `identity` and no `admit` |
| Resume a numbered chunk | `--from-chunk` / `--to-chunk`, rewrite `validate.json` or `commit.json` | Confirmation idempotency key and the chunk receipt. A repeated commit of the same items is `replay` |
| Rollback | Removed (ADR 0192); the script accepts only `plan`, `validate`, `commit` | None. Forward correction only |
| New Film from a guess | `admit` on an inferred item | Rated candidates use `identityStep` and a page check (`kind: 'lid'`), not title/year |

## Who calls the HTTP prefix

In-repo production caller of `/api/letterboxd/baseline/`: `src/worker.js` dispatches the prefix to `handleBaselineRequest`. No workflow, cron, Personal module or Admin module fetches that URL. Admin calls `commitBaselineChunk` directly.

Other readers of the CLI module: `scripts/letterboxd-display-exclusion.mjs` imports `ImportError`, `loadVerifiedPlan` and `planItem`. `build` requires `--plan` to match the ZIP and requires the snapshot to reproduce the plan items as `accepted` matches only. An inferred item in that plan fails the comparison. The script performs no HTTP call. Tests import the script or call `handleBaselineRequest` in process (`tests/letterboxd-baseline-import.mjs`, `tests/letterboxd-baseline-chunks.mjs`, `tests/letterboxd-inferred.mjs`, `tests/letterboxd-admission-callers.mjs`, `tests/letterboxd-admission-closed.mjs`, `tests/admin-letterboxd-archive-api.mjs` for `planItem`). GitHub workflows do not name the script. `src/personal-control.js` stores `identity_kind` on a planned import row and does not call the route.

## Shared chunk key

`letterboxd/imports/<sha>/chunks/<n>.intent.json` and `.receipt.json` are one namespace. Admin `lbaOwnBaseline` returns `foreign` when the stored `itemsHash` is not the Admin plan hash, and `commitBaselineChunk` throws `chunk_conflict` (Admin surfaces `idempotency_conflict`). A CLI plan that included inferred rows, or that chunked a different item order, does not match an accepted-only Admin plan of the same ZIP and the same chunk index. Admin must not complete, overwrite or renumber that object. Same hash replays. Different hash stops and leaves the intent or receipt, including facts written before a missing receipt. No automatic retry and no production read of those keys is part of this census.

## Finds reader

Runtime Finds reads only `letterboxd/display-exclusion.json` on the catalog request. The runbook `docs/runbooks/finds-display-exclusion.md` builds a new file from `--zip`, `--plan`, `--snapshot` and `--view-index-d1`, then an owner places the object out of band. There is no Worker writer for that object. A fresh list still needs an accepted-only plan directory. The deletion keeps that offline input and a compatibility test; it does not add a remote writer or an inferred admission. The placed object remains the reader input until a separate placement.

`scripts/letterboxd-reconcile.mjs` does not import the CLI. The runbook option `--imported` points at a private `plan.jsonl` the operator already has.

## Branches A–C

All three run inside `commitBaselineChunk` only when the item still carries `identity: "inferred"` or `admit`, which `validateBaselineRequest` allows and which Admin's `baselineItem` strips.

| Branch | Condition | Write before a verified original code | Refusal and replay |
| --- | --- | --- | --- |
| A | inferred, no `admit` | `linkEffects` writes the inferred mark and the Ratings link immediately | Alias conflict notes the conflict and writes no fact. Replay of a receipt does not link again; the first commit already did |
| B | inferred with `admit`, admission route `d1` | `beforeCanonical` runs `linkEffects`, then `admitInferredAtD1` records `restricts` / `title_year_search` | `conflict` and `lid_only` stop before the link. `refused_after_link` keeps the link and writes no fact. Replay calls `admitInferredAtD1` without `beforeCanonical` for receipt rows `admitted` or `present` |
| C | same request, route not `d1` | `admitInferredFilm` writes the R2 receipt `identity: "inferred"`, then the link | A code bound to another movie writes nothing. `withdrawInferredAdmission` deletes only the entry this commit just created. Tests: `tests/letterboxd-inferred.mjs` |

Admin facts apply never enters A–C. That is why retiring the HTTP prefix removes the live guessed-link writer without changing the accepted-film commit.

## Not established

Whether any production intent or receipt for this route is unfinished. This census does not read production. Historical evidence files that mention the route were not re-executed. The date the owner last built a Finds exclusion list is not in the repository; the builder's code requirement for an accepted-only plan is.
