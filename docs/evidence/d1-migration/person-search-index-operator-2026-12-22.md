# AIR-982: Person search index operator (offline)

Date: 2026-12-22 (UTC). Level: L0, scratch SQLite. No production read or write, no Cloudflare call.

## Scope

`src/person-search-index-operator.js`, the owner-only MCP tool `person_search_index_operator`: the execution path for steps 2 to 5 of the [backfill runbook](../../runbooks/person-search-index-backfill.md) on the S3 planner. Schema used: `migrations/staged/person-search-index.sql` on the real migration chain.

## Results

| Command | Result |
| --- | --- |
| `node tests/person-search-index-operator.mjs` | passes: typed refusals on absent and partial schema; dry run writes nothing and returns no name or id; refusals write nothing; pins moved between read and batch roll it back; a concurrent writer is caught by the S2 input fence; partial failure and resume; repeat plans nothing; readback; over-reference and unplannable units; `dry_run` to `apply` to `parity` to `open_marker` to reader name answers; marker refused for dirty, partial, expired, moved or unknown passes |
| `node tests/person-search-index-operator-mutation.mjs` | 29 mutants of the operator guards, all killed |
| `node scripts/run-tests.mjs --suite core --continue-on-failure` | all 1089 files run; one failure, the R2 write-site inventory, which then passed with the checkpoint classified in it |
| `node build.mjs && node --check dist/server/index.js` | pass; a one-off run of the built bundle took one Person through `apply`, `parity` and `open_marker` |

## Not measured

Production Person count, call latency, rows read by the pin queries, and whether a window without Person writers long enough for a full parity pass exists. A pass is ended by any Person write.
