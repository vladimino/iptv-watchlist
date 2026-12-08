# AIR-762: O2 operation executed — 844 committed merges and final validation PASS (8 Dec 2026)

Dated record of the Canonical Person O2 execution under [AIR-762](https://trello.com/c/86deliDI) (ADR 0236 decision 11 step 4, ADR 0242), for independent acceptance. The operation is complete: seed, baseline reconciliation passes with causal-delta catch-up, and final-watermark validation are all green. No authority mode changed (still `legacy`/0 — O3 is a separate operation), no Film work was paused, and no flag/Task/Access state was touched.

## Sequence and pauses (all stop/resume points preserved)

1. **Preparation** (PR [#1339](https://github.com/vladimino/iptv-watchlist/pull/1339), merged `76bb2f8a`): dormant operator + offline proof; owner GO on pin `02140f5f…`.
2. **First execution:** `--status` (legacy/0, shadow 0/57,803) → `--preflight` (1,555 ready merges, 0 blockers of every class, typed legacy keys 0) → `--seed` stopped at 3,000/57,803 on a proven D1 overload rejection. Pacing/read-retry/seed-retry fix landed as PR [#1352](https://github.com/vladimino/iptv-watchlist/pull/1352) (pin `3837189e…`); seed then advanced by reruns 3,000 → 17,000 → 19,000 → 20,000 → 21,500 (pause recorded in the classification evidence below), and one further rerun under the same pin reached 22,500 before [#1357](https://github.com/vladimino/iptv-watchlist/pull/1357) merged, pausing on the write-path overload presentation (HTTP 5xx `write_uncertain`, unrecognized by the retry predicate). Classification fix landed as PR [#1357](https://github.com/vladimino/iptv-watchlist/pull/1357) (pin `2626e52d…`).
3. **Seed completion** under pin `2626e52d…`: pass 1 (missing-only) finished all 57,803 records across reruns; the final `--seed --batch-size 100` invocation (probe pass otherwise exceeds the 100 KB rendered-statement transport limit) completed pass 2 repairs (2 batches, claim gaps 4+2) and the typed-evidence pass (0 written — no mappable typed legacy keys exist in production, confirming the dated census). Final seed state: records 57,803, aliases 57,464, credits 116,650 — identical counts to the legacy authority.
4. **Post-seed preflight** (watermark `2026-12-08T10:35:09.053Z`, authority `legacy`/0, Film/Person `d1`/`open`/2, owner generation 1, revisions digest `cf9e253e…`): ready 844 merges (711 humans already settled by seed sibling admissions), 0 splits, `continuationRequired`/`pendingOwnerSame`/`blockedBySplit`/`unproven` all 0, candidates 278 (`same_name` 223, `name_only` 55 — computed findings, non-blocking), competing claims 0, all validation-SQL counts 0. Baseline + record-keyed facts saved operator-locally (the facts the final validation compared against).
5. **Run, first execution:** 60 merges applied, then deliberately stopped by owner choice to fix the loop cost (per-batch re-snapshots measured ≈24 min/20-unit pass). Drain fix landed as PR [#1373](https://github.com/vladimino/iptv-watchlist/pull/1373) (pin `082a7438…`); new owner GO on that pin.
6. **Run, completion:** the drained continuation applied the remaining 784 merges (ledger total **844**), reached a complete full plan, and stopped only at its internal final validation: `claims_parity` failed with exactly 6 missing derived claims — all native `letterboxd_person` keys for slugs containing spaces, invalid under `KEY_FORMS` and therefore never stored by any writer path, while `deriveClaims` expected them. Every other check was green. Definition fix landed as PR [#1381](https://github.com/vladimino/iptv-watchlist/pull/1381) (merged `04c6d2a7`): the derived claim universe applies the shared `validKey`; the stored map stays unfiltered.

## Final readback (the one routine `--validate` from the merged tree)

Executed once from merged tree `8c0f00ca…` (descendant of the fix merge; operator bytes unchanged, pin `082a7438…`), with the original post-seed baseline/facts, result `ok:true`, `writes:false`:

- Checks (8/8): `no_unexecuted_merge`, `no_person_spans_two_humans`, `no_unbounded_remainder`, `no_pending_owner_same`, `claims_parity` (`missing: [], extra: [], wrong: []`), `zero_competing_effective_owners`, `every_record_has_one_person`, `lossless_facts` (`lost: 0, altered: 0, added: 0, rejected: 0` vs the post-seed baseline facts).
- Validation SQL: all seven counts 0 (`nativeKeyOnTwoPersons`, `claimNotEvidencedByItsPerson`, `redirectCycle`, `retiredPersonWithRecords`, `evidenceOwnedByOtherPerson`, `aliasOwnedByOtherPerson`, `creditOwnedByOtherPerson`).
- Totals at validation: records 57,803, proven humans 56,239, ready 0, applied 1,555, merges/splits remaining 0, candidates 278 (computed findings, non-blocking), issues 0; competing claims 0. Diagnostics: shadowed 57,803, missing 0, typed-legacy gaps 0, owner `same` decisions 0.
- Honest gap: this operator version's validate result does not emit its snapshot digest/watermark field; the recorded watermark above is the post-seed baseline watermark, and the validation snapshot's own diagnostics/totals are as printed here. No second validation was run to fill the gap (exactly one was instructed).

## Resulting state and what did not change

- `person_merge` ledger: **844 committed merges** (60 by the deliberate stop + 784 by the drained continuation); membership is the reconciled one (56,239 proven humans over 57,803 records). Record-keyed facts (records, evidence, aliases, credits) are byte-identical to the post-seed baseline except `person_id` membership — merges/splits changed membership only, as designed.
- Authority remains `canonical_person_authority` `legacy`/0 (O2 flips nothing); legacy tables were never written by the operator; claims recomputed by the writers are in exact parity with the derived universe under the KEY_FORMS contract.
- Rollback, if ever needed, is per-merge ledger splits (`splitPerson` reverting a `mergeId`), each its own approved operation; code rollback does not revert D1.

## Known follow-ups (not O2 blockers)

- `claimsOfKeys`/`keysOfPersonsSql` in the S2 writer path do not apply `validKey` (a future merge involving a spaced-slug record could insert such a claim through that path): coordinator-scoped writer-consistency follow-up before O3, recorded on the card; O2's green validation does not depend on it because no spaced record participated in a merge.
- Downstream: V1 shadow parity ([AIR-763](https://trello.com/c/ETPLQq6T)) was waiting on this completion; O3 remains a separate owner-gated operation.

## Documentation impact

This evidence record and both evidence indexes. The execution itself is recorded in the [reconciliation runbook](../../runbooks/canonical-person-reconciliation.md) operator section as updated by its three fix PRs; no further contract change is made here.
