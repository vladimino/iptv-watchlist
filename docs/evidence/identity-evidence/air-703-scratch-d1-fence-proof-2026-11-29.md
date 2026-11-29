# AIR-703: scratch D1 proof of the commit-time fence (2026-11-29 UTC)

Scope: the bounded synthetic verification of migration `0056_identity_evidence_commit_witness_fence.sql` ([ADR 0227](../../adr/0227-commit-time-compatibility-fence-for-identity-evidence-writers.md)) on a real, empty, throwaway D1 database, under the owner's separate scratch GO. This is NOT the production apply: production D1 (`iptv`), its credentials and its data were not read or written, no writer was activated in production, and no flag, Scheduled Task, Access rule or deployment was touched.

## Resource and method

- Database: a new D1 named `iptv-air703-scratch`, created through the Cloudflare API connector under the owner's per-resource permission. A first attempt used a wrong operator setup (the control row was inserted by hand, which the control triggers correctly refused, so no writer became active and the fence cases of that run were not valid); it was discarded, the database was deleted and recreated empty, and only the second run below is evidence. The database id is not recorded here.
- Schema: the repository migrations `0001` to `0055` applied in order through the D1 REST `query` endpoint (55 of 55 applied), then `0056` applied alone. `schema_contract.version` read 56.
- Cases ran through the D1 REST `query` endpoint with the `batch` body (one atomic D1 batch per case) with `PRAGMA foreign_keys` reading 1. All rows are synthetic (`film:scratch1`, `lidA`, keys `new|1`, ...). Activation used the real change-row path (`identity_evidence_writer_change`; the control row is applied by its own trigger).
- The expected definitions are `FENCE_DEFINITIONS` of `src/identity-evidence-fence.js` at the HEAD of this branch.

## Result: PASS

| Check | Observed |
| --- | --- |
| Exact definitions | 11 of 11 enforcement objects present; none missing, none altered against `FENCE_DEFINITIONS`; the 5 pin rows equal the expected trigger definitions |
| Initial state | version 56, witness rows 0, guard rows 0, writers not `off`: 0 |
| Writer `off` (inert) | a `resolver_chunk` history insert without a witness succeeds |
| Gate green | `activate` of `discovery_decision` and `claim_alias_bridge` accepted with the exact definitions present |
| Deferred FK, orphan only | a batch holding only a witness fails whole at commit; witness rows 0 afterwards |
| Deferred FK, orphan plus unrelated | a batch of an orphan witness and an ungated history row fails whole; the unrelated row is absent; witness rows 0 |
| Old fresh insert | a history insert without a witness is refused (`identity_evidence_commit_witness_missing`), no row |
| Compatible consume | witness plus guarded history insert commits both statements; the witness is consumed, rows 0 residual |
| Refusals | a replayed insert after consume, a stale control generation, a payload mismatch, a missing evidence key and a wrong control writer are each refused whole, with nothing written and no witness left behind |
| Transfer opening | an old `UPDATE ... state='loading'` is refused; the compatible opener with the `open` witness succeeds and leaves no witness |
| Claim boundary | an old fresh claim insert is refused; the compatible claim (exempt `rootless`) commits; an old `INSERT ... ON CONFLICT DO UPDATE` over the existing key is refused; a transfer-style insert (`trusted = 0`) is not gated |
| Gate red | with one fence trigger dropped, `activate` of `discovery_owner` is refused (`identity_evidence_fence_definition`); `deactivate` is still accepted under the damage |
| Restore | after re-creating the dropped trigger from its pinned text, the definitions readback again shows none altered |

Notes: the database error text on a failed deferred-FK commit is a D1 rollback message and not a SQLite FK name; the evidence is that the batch failed and left no row. Row counts are exact; D1 latency, `rows_read` and `rows_written` were not measured here.

## Not done (separate gates)

The fresh L0 production preflight and the L3 apply of `0056` to production D1 are not done and need their own owner GO with an exact pin. This scratch pass is not a production apply. The scratch database was not deleted by this report; its removal is for the controller within the agreed scope.
