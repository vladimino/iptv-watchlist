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

Head `914e04b` (merge of `main` at 6 Dec 2026 into the AIR-836 branch), tree `ea20066efa34`: `npm run test:all` as run by the pre-push hook (`--suite all --isolate-measurements`, 1800 s per file) passed completely: core 753 of 753 files (614 s wall) and non-functional 39 of 39 files (486 s wall), including `canonical-producer-driver-mutation.mjs` and `canonical-producer-driver-mutation-b.mjs`. Under the 300 s per-file limit of an ad-hoc `npm run test:all` on this container those two files time out (they exit 0 when run alone, 409 s and 404 s), which is a runner-limit effect independent of this change, as it touches no producer code. The three core CI jobs of the PR are rerun per head.
