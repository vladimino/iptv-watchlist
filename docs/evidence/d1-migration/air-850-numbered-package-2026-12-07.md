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

## HOLD correction addendum (7 Dec 2026, about 17:35 UTC review)

Independent review of PR #1336 at `04c55d91` returned HOLD with one production blocker, now fixed
on the same branch (current main merged in first; no new migration in it, predecessor stays v68):

- **Retained stage history no longer blocks.** The first package refused any `published_epg_stage`
  row; production retains every completed stage forever. The operator now counts retained stages
  for preservation but refuses only an actually active claim (`loading`/`validated` with an
  unexpired or NULL claim expiry, `publish_stage_present` with `activeStages=<n>`). An expired
  interrupted stage does not block. Operator fixtures now cover retained published stages, an
  expired loading stage (apply succeeds, every stage/stage row intact), a future-expiry claim and
  the NULL-expiry claim (both refuse).
- **Dated live observation recorded by the review** (read-only, 2026-12-07 17:34:27 UTC; not a
  preflight or GO): D1 `iptv` UUID `3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb`, singleton integer v68,
  authority `d1`/`open` generation 532, 532 published stage rows and zero loading/validated rows,
  451,486 show rows, 1,165,346 stage-row records, Discovery lease expired, all five new columns
  and four index names absent; serving Worker `381ee6d4-ce16-4268-96de-961b8a619afa` at 100% with
  effective `AVAILABILITY_SOURCE_REFS` off at 17:34:04 UTC.
- **Representative-volume local measurement** (same scratch fixture shape, seeded at those counts:
  451,486 shows, 1,165,346 stage rows, 532 published stages; order-of-magnitude only, no gate):
  whole candidate apply 2,425 ms; stepwise ALTERs 4,983 ms (separate invocations, local journal
  artifact), by-film index 38 ms, unbound-TMDB 42 ms, unbound-LID 93 ms, reference-less index
  214 ms. Preservation verified at that volume: all counts intact, version 69, zero non-NULL
  references in both tables.
- **Flag naming aligned:** the Controller-side condition is an effective `off` reading (the GO is
  not issued/confirmed otherwise); the operator enforces only the attestation expiry
  (`flag_proof_expired`). The GO names both proof expiries, and acceptance retains a post-apply
  independent flag observation (still `off`).
- **Superseding operator pin:** `a3ab34a7908cb267453e1b719e575c6cb15064ce3b9fc17764a76a71ba56c24d`
  (the pins table above is the at-preparation record; file, manifest and reference pins are
  unchanged). The runbook GO table carries the current digest.
- Coordination note from the review: current main was merged into this branch for combined CI;
  the concurrent E1c work (#1335) still reads the staged SQL path in its new fixture and should
  adapt to the numbered migration on the explicit predecessor fixture when it rebases, after this
  package. Nothing waits on E1c and no live data is deleted.
