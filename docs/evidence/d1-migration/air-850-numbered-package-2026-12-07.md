# AIR-850 (E2): provisional exact numbered operator package for the availability typed source references

**Date:** 7 Dec 2026, about 17:23 UTC (local scratch runs). **Scope:** offline preparation only. No
production read or write, no admission to `main`, no apply, no flag change. Base
`277a5ab5f1ffe502328b023e54aed9a2222f01c8` (main after PRs #1332 and #1334). Card:
[AIR-850](https://trello.com/c/s1l6mDEw). Predecessor evidence:
[air-850-availability-source-refs-candidate-2026-12-07.md](air-850-availability-source-refs-candidate-2026-12-07.md).
Plan: [availability-source-refs-apply.md](../../runbooks/availability-source-refs-apply.md).

## What was prepared

Following the Controller handoff on the card (offline candidate accepted and merged in PR #1332;
AIR-850 proposed next by readiness, number provisional, admission only after Controller coordination
and the exact owner L3 GO), the staged E1a file moved into the provisional numbered migration and
the existing operator gained its fifth single-file window:

- `migrations/0069_availability_source_refs.sql`: predecessor guard (one contract row at v68, the
  downgrade trigger, both tables, no new column/index name), the staged structural guard and DDL
  statements verbatim (staged header comments replaced by the numbered header), downgrade-trigger
  re-assertion, bump to 69. 13 statements.
- `scripts/d1-migration-window-production.mjs` `--window v68`: the v67 pattern scoped to the
  Availability facts only (authority pointer/generation, stage presence, show/stage counts,
  reference counts via the E1a/E1b probe text, Discovery lease by real expiry without its token).
  Refusals include `publish_stage_present`, `discovery_busy` and `flag_proof_expired`; the
  flag-off proof is the Controller's existing safe flag observation attested by `--flag-off-until`
  (the operator cannot see the Worker environment and invents no control plane). One bookmark
  (`before69`), fresh reread, one atomic batch, bounded readback, stop on unknown, no retry.
- `scripts/d1-migration-window-v68-reference.json`: generated from the unchanged chain on scratch
  SQLite (`buildV68Reference`), carrying only the prior accepted AIR-873 alternate
  (`canonical_producer_chain` derived fingerprint, untouched by 0068 and 0069).
- Tests updated to the numbered file: the E1a suite and both binding suites build to the v68
  predecessor explicitly and apply the numbered file; the chunk-budget binder fixture applies the
  numbered DDL statements on its 0001–0011 chain; the candidate suite proves the actual numbered
  migration; the new `tests/d1-migration-window-v68.mjs` proves pins, reference regeneration
  equality, read-only status, populated apply with preservation and NULL references, every refusal
  classification, atomic/lost/readback failures, quiet and flag-off expiry, and intervening vs
  unrelated writes. The v67 window test no longer asserts the shared operator digest against the
  historical 0068 runbook (the operator file legitimately grows with later windows; its window
  pins stay asserted).

| Pin | Value |
| --- | --- |
| Numbered file SHA-256 / Git blob | `15ed953917dd434d8c0fde958ae361b8eca55d990ab19b0a2199af1c533e50f0` / `537b9559dbfbd0c8e9491b78c60151e3c931b69d` (5,157 bytes) |
| `--manifest-sha256` (file pin + v68 reference) | `f5fe3b2afffe1191c4e6a18570e96a75dacd236ea98a010cb398c1e1cf2486d9` |
| `--operator-sha256` | `0f770ad11ae946434383bed321f3e980eb83e70ee13cdd21cd084a63ff4dbda9` |
| v68 reference SHA-256 | `4d63325dc9072a205e99b109c8454407d34f49ed79967a870d6cf0ac846ad3fd` |
| Staged E1a bytes carried (provenance) | `2a2977759fe0b8607decde8872e94d83fc0a2081ef739c85fe7fd3173bc62e00` / `3c3b8a4b71bb2f1888bd11d14b8585b8562a4aa9` |

## Local verification (clean worktree, Homebrew sqlite3 first in PATH)

- `node tests/d1-migration-window-v68.mjs` — PASS (`d1-migration-window-v68 ok`)
- `node tests/d1-migration-window-v67.mjs` — PASS (operator regression)
- `node tests/availability-source-refs-apply-candidate.mjs` — PASS (60,000-row cost logged again)
- `node tests/availability-source-refs.mjs` — PASS (E1a suite on the numbered file)
- `node tests/availability-binding.mjs`, `node tests/availability-binding-discovery.mjs` — PASS
- `node tests/discovery-chunk-budget.mjs` — PASS (binder block on the numbered DDL statements)
- `node tests/test-classification.mjs` — PASS (817 files, core 763)
- `npm run build` — PASS

The pre-push local full suite is not claimed: it aborts at the first failure in untouched
`tests/canonical-producer-driver.mjs` under the local Homebrew sqlite3 (double-quoted literal
handling), a pre-existing environment failure already recorded on PR #1332; exact-head CI is the
authority for the full suite.

## Limits and next steps

- The number 0069 and predecessor v68 are the provisional worked example. Admission requires the
  schema delivery Controller to confirm the actual predecessor and queue order; if either moved,
  guard, bump, window name, reference and every pin are recomputed and re-reviewed. The exact owner
  L3 GO is recorded before the numbered file merges; the apply itself and its readback are separate
  operations after that.
- Live show/stage counts, target identity, serving Worker version and the effective
  `AVAILABILITY_SOURCE_REFS=off` observation are all re-observed at preflight for the admitted
  package; no production observation was made for this preparation.
- AIR-849/E1c continues independently and is not waited for; E3 activation stays separate after
  the schema apply.
