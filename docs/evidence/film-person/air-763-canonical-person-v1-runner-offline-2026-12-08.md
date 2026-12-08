# AIR-763: offline preparation of the Canonical Person V1 live parity runner (8 Dec 2026)

Dated record of the offline delivery for card V1 ([AIR-763](https://trello.com/c/ETPLQq6T)) of [ADR 0236](../../adr/0236-canonical-person-lifecycle-and-person-enrichment.md) decision 11 step 5. **Offline only.** No production D1/R2 read or write, no snapshot, no census, no flag, Task, producer run, provider call or live harness run. The live V1 execution is a separate outcome that needs the owner-approved read-only scope in the [runbook](../../runbooks/canonical-person-reconciliation.md#the-v1-runner-air-763-preparation-dormant) and a GO naming the runner's exact bytes. Prerequisites (O2 [AIR-762](https://trello.com/c/86deliDI), S8 [AIR-759](https://trello.com/c/9KHB6NgO), S7 [AIR-758](https://trello.com/c/1eBLNbvZ)) were complete per the card on 8 Dec 2026.

## What was delivered

- `scripts/canonical-person-v1-parity.mjs`: `--status`, `--estimate`, `--verify`. It composes only existing parts: the O2 `readSnapshot`/`readFacts`/`pacedFetch`, the real S7 reader and the pure S8 `compareParity`; no second resolver, mapping, writer or schema. The O2 baseline/facts files are only read.
- `tests/canonical-person-v1-parity.mjs` (core suite): the whole V1 collection against a scratch sqlite reconciled by the real O2 operator (seed, preflight with state, run).

## What the offline test proves

| Property | Outcome |
| --- | --- |
| Pass on a reconciled world | `ok` and `passed` true over the full holder cohort; digests match; reader coverage complete; facts lossless against the O2 baseline facts; the O2 merges appear as `expected_dedup` and as `movedPersons` named per Person; claims probed through the S7 resolver |
| No side effects | Every statement of a full run is a `SELECT`/`WITH`; zero batches; the database dump and the O2 `baseline.json`/`facts.json` bytes are identical before and after |
| Transport guard | A write verb, a second statement, a batch, a non-JSON or extra-field body, or a non-GET/POST method is refused before sending; a `WITH` answer stating written rows is an error, as for `SELECT` |
| A subset cannot pass | `--reader-scope multi` yields `ok` with `passed` false and `reader_coverage_missing` findings |
| Loss is reported | A shadow credit and a name alias removed after O2 give `ok` false, `loss`/`regression` findings and `facts.lost > 0` against the O2 baseline facts |
| Movement during the read is refused | A Person revision bumped during the reader phase stops with `snapshot_moved_during_verification` naming the Person; no report |
| Transient overload | An explicit overload on a recursive `WITH` reader statement is retried once with the bounded backoff and the run still passes |
| Refusals | wrong pin, missing/unreadable O2 state, `baseline_before_seed`, report file inside the O2 state directory or already existing |
| Read cost bounds | Reader statement counts per holder (15-16, 9-11 per filmography page) and per key (8-9) are asserted against the real reader for every holder shape of the fixture and feed `--estimate` |
| Dormancy | No module under `src/` references the runner |

## Not proven and open for the live run

- Live data shapes and the wall time of a full-cohort reader pass: at the measured 15-16 + 9-11 requests per holder over about 56,000 holders the run is hundreds of thousands of paced requests, so the owner must approve scope, estimated requests and window from the live `--estimate` before `--verify`; a quiet window matters because any Person revision moving during the read stops the run (`snapshot_moved_during_verification`) by design.
- The records of an in-memory full-cohort reader pass are not measured; if memory proves a constraint the remedy is a design change reviewed with the Controller, not an implicit cap.
- No V1 PASS and no O3 recheck is claimed.

## Documentation

Updated: the [reconciliation runbook](../../runbooks/canonical-person-reconciliation.md#the-v1-runner-air-763-preparation-dormant) (V1 runner section), the [Canonical Person reference](../../reference/domain/canonical-person.md), the [D1 schema contract](../../reference/data/d1-schema.md) (V1 reads, no schema change) and both evidence indexes. No Mermaid diagram changed and no architecture, ADR or runtime topology changed.
