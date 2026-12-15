# AIR-910 baseline deletion proof

Date: 2026-12-15. Offline only. No production read.

The deletion removes `POST /api/letterboxd/baseline/*` from the Worker dispatcher and makes `handleBaselineRequest` answer 404 without reading or writing a body. `validateBaselineRequest` rejects `identity` and `admit` before an intent. `commitBaselineChunk` still seals an accepted chunk, reuses a matching open intent, replays a matching receipt through `ensureChunkClaims`, and refuses a foreign intent or receipt without changing that object.

The verified-only `plan` still writes `origin.json` and `plan.jsonl`. `scripts/letterboxd-display-exclusion.mjs build` consumes that plan. A plan the snapshot does not reproduce is refused. `--include-inferred` and `--tmdb-results` are refused.

Not established: whether any production intent or receipt for this route is unfinished, and when the owner last built a Finds exclusion list.
