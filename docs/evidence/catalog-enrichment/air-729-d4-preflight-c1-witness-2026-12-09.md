# AIR-729 D4: bounded read-only preflight and the C1 runtime version witness (9 Dec 2026)

Dated evidence, not runtime authority. Every production read below was a SELECT or GET (`rows_written` 0, no batch sent); nothing was written, applied, run, rolled over or changed. This is **not** an activation GO and not a flip.

## Reads of 9 Dec 2026 (after the deploy of `44544dd`)

Times of the reads: the default `d1-migration-window-production.mjs --status` and the first D4 `--status` at 18:03 UTC; the EPG, C1 and chain SELECTs at about 18:10-18:20 UTC; the corrected full-chain read `--window v71 --status` and a second D4 `--status` at **20:24 UTC** (the `at` of the operator output is 2026-12-09T20:24:12Z), later than the first reads, with the same result (`chain.verified` true, 24/24, control mode `enforce` revision 2, gate `off` revision 1). These are historical executor evidence, not fresh activation pins.

| Item | Result |
| --- | --- |
| Serving Worker | deployment `e528e677`, version `c59a6208`, 100 %, 17:56:56 UTC, commit `44544dd` (#1415), which contains D3 `7504cc3` |
| D4 `--status` | schema v72, 24/24 pinned definitions (missing and mismatched empty), one control row, mode `enforce`, control revision 2, gate `off`, gate revision 1, `requireDecision` `ready`, rollback `already_off` |
| Full chain (read at 20:24 UTC) | `d1-migration-window-production.mjs --window v71 --status`: `chain.verified` true, `missing`, `changed`, `extra`, `early` empty, accepted alternate `table:canonical_producer_chain`. The operator's default (39-54 manifest) status reports `verified` false beyond its prefix and is not the check |
| Producer | no nonterminal instance; last chain owner `pw_e5b4e40a_11` complete, no live lease |
| EPG | `epg_20261209_0` running; the `control` document (revision 760) records `versionId` `c59a6208` written by the executing step (`src/epg-orchestration.js`), equal to the serving Worker version; orchestration mode `cloudflare`; step lease held by a live executor |
| Cron | more than 15 minutes since the serving deployment |
| Catalog Enrichment | `ce-00000076` running on Workflow version `53e6477d`, lease `lease-ce-00000076-2`, run record without a witness: **unknown** |
| Deploys on `main` | no queued or in-progress `Deploy to Cloudflare` |

## The C1 gap and its fix

Provider data gives the Workflow version (`version_id`, `created_on`, `started_on`) but no link to a Worker version, and no documented version-selection contract was found. The creation times of the Workflow version and the deployment differ by about 1.7 seconds, which is a timestamp inference and is not accepted. The owner chose a runtime witness: the instance body records `CF_VERSION_METADATA.id` into the existing run record inside its writing step's callback before the step's first effect, and a step whose witness cannot be confirmed does not write (see the [domain reference](../../reference/domain/catalog-enrichment.md)); unknown blocks only the D4 GO. Offline proof: `tests/catalog-enrichment-workflow.mjs` (recorded before the writing step with instance and round, replaced on a version change and not rewritten when unchanged, absent or malformed metadata never keeps the old version, a stale owner cannot write, kick and handover do not stamp or inherit, a malformed stored witness reads as unknown, a cached step result is not a witness).

## Nightly non-functional failure

The `Non-functional tests` run on `44544dd` failed in `film-person-reader.mjs` on the timing assertion `completed slots are indexed once, not scanned per Film` (an 8000 ms bound). The same workflow also failed on `7504cc36` (8 Dec), `1429160c` (7 Dec) and `f2aca9d9` (6 Dec) and passed on 5 Dec, across unrelated commits. It is a daily, non-deploy-gating test of a Film/Person reader; it does not touch the receipt gate or the control row and is not an added D4 gate. The cause of the slowdown is not analysed here.

## Limits

Nothing here proves C1 compatibility until a natural C1 round on the delivered code records its witness; the preflight is then repeated against the updated runbook, and only then can an exact GO envelope be assembled. No flip, rollback, drain, rollover, migration, flag, Task or Access change was made.
