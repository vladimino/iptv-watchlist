# AIR-910 baseline deletion proof

Date: 2026-12-15. Offline only. No production read.

The deletion removes `POST /api/letterboxd/baseline/*` from the Worker dispatcher. Those paths are absent: the Worker answers 404 and does not read or write a body. `validateBaselineRequest` rejects `identity` and `admit` before an intent. `commitBaselineChunk` still seals an accepted chunk, reuses a matching open intent, replays a matching receipt through `ensureChunkClaims`, and refuses a foreign intent or receipt without changing that object. AIR-903 routes rating and watched observations through Personal Stage A only after that stage is open at its flip generation. This deletion does not open the stage. While the marker is legacy, the accepted-chunk writer keeps the document path and skips projecting a relational result.

The verified-only `plan` still writes `origin.json` and `plan.jsonl`. `scripts/letterboxd-display-exclusion.mjs build` consumes that plan. A plan the snapshot does not reproduce is refused. `--include-inferred` and `--tmdb-results` are refused.

Not established: whether any production intent or receipt for this route is unfinished, and when the owner last built a Finds exclusion list.
