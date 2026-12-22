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

## Revision after independent review (same day)

* The pass no longer pins global counts. It keeps a fingerprint per id range and walks only moved ranges again (`settle`); the opening batch asserts the hard pins, the global Person count, record count and revision sum of the last fingerprint read, and the index structure.
* Soundness: Person rows are never deleted by `src`, so revision sums only grow. Every writer of a name or of membership bumps a revision in its own batch. Two bump only the **record's** revision, not the holder's (`recordLocalizationSources` for kind `person`, and the dictionary demotion), so a fingerprint also sums the member records' revisions. Code older than the S2 writer seam maintains no unit: hence the runbook precondition.
* `apply` and `open_marker` assert the Film/Person gate inside their batches.
* `retiredWithoutRedirect` (a Person with no record and no redirect) blocks the gate.
* Failures answer a sanitized class and the batch index.
* **Accepted deviation from ADR 0270 decision 3:** no own intent, receipt or recovery with a pre-image; readback and planning again from the authority, because the index is fully rebuildable. Accepted by the Product Owner on 2026-12-22 («принимаю отступление») and recorded as a dated amendment note on that decision. `requestId` is a log correlation id only.

## Scratch scale probe

SQLite on the session host, 95 500 synthetic Persons, one record each, 20 term rows each, 2 000 ranges. It shows query plans and order of magnitude, not D1 latency.

| Query | Time |
| --- | --- |
| all 2 000 range fingerprints (index searches; bound list 100 KB) | 0.17 s |
| strays | 0.60 s |
| the three structure assertions | 0.08 s, 0.08 s, 0.13 s |
| checkpoint size | about 570 KB |

## Not measured

Production call latency, rows read, and the duration of the fingerprint, stray and structure queries at production size (about 95 500 Persons on 12 Dec 2026). How often writers move ranges between two settles in production, so whether three open attempts are enough.
