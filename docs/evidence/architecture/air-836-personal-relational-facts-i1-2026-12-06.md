# AIR-836: relational Personal facts, schema, writer and typed reader (ADR 0246 node I1), offline

Date: 6 Dec 2026 (UTC). Scope: L0 offline. No production read or write, no schema apply, no upstream call, no flag, Task or marker change.

## Method

Every test builds a scratch SQLite database from the real active migration chain (`migrations/NNNN_*.sql`) plus `migrations/staged/personal-facts-relational.sql`, wrapped by the D1 stand-in (batch is one transaction; statements need bound parameters). The retained comparator is loaded from `src/letterboxd-facts.js`, which is untouched.

## Scenario matrix and where it is proven

| Area | Test |
| --- | --- |
| Inert state: absent tables, closed or held stage, wrong flip generation | `tests/personal-facts-writer.mjs` A |
| Precedence by the retained comparator, Diary `ingestedAt` order | writer B |
| Append-only history, explicit none, watched false with rating | writer C |
| Floors: exact publication exception, carry, parity | writer D |
| History import (plan and apply) | writer E |
| Guard, bounded retries, lost response replay, extra guards, validation | writer F |
| Three-valued reads, coverage, unavailable reasons, indexed plans, source observations, lineage | `tests/personal-facts-reader.mjs` |
| Dormancy: the real build bundle holds none of the Personal tokens | reader |
| Provenance triggers, ledgered holder change, append-only | `tests/personal-reassignment.mjs` A |
| Merge, collision both ways, displaced rows, rev travel, refusals | reassignment B, C |
| Split: exact restore, post-merge survivor write kept, `needs_owner` fail-closed, stale refusal | reassignment D |
| Exact per-key guard: a floor republished between read and batch refuses merge and split and is preserved | reassignment E (P1.1) |
| Split reconciles the fact/floor pair on the survivor (the newer floor is materialized with its history entry, the older fact kept in `personal_displaced`, never a floor without a fact; `floorParity` zero) | reassignment E (P1.2) |
| Ownership of post-merge writes is checked for every kind, also one the merge did not move, against lineage, moved fact and floor sources and the moved attributed source observations (an alias with no lineage row); a survivor-owned new kind stays | reassignment E (P1.3) |

## Limits

Offline stand-in, not a D1 run: D1 limits are those recorded in the schema contract, not measured here. The apply, the activation of any stage, producers and consumers (I2 to I7) are separate gated work.

## Full-suite status

Core suite (`npm test`, 746 files): green at the tested heads; the PR's three core CI jobs passed on the earlier head and are rerun per head. Nightly set (`npm run test:all`): the one run made stopped after its first failure and did **not** reach 16 of its 39 files; `canonical-producer-driver-mutation.mjs` and `canonical-producer-driver-mutation-b.mjs` had exceeded the runner's 300-second per-file limit when run six files at a time. Run alone, in parallel with each other and nothing else, both exit 0 (409 s and 404 s), above the runner limit regardless of this change, which touches no producer code. The remaining nightly files were not run to completion at any head of this PR; no claim of a full `test:all` pass is made. The local pre-push hook records a pass of its own pre-push suite for the pushed tree; that is not a `test:all` record.
