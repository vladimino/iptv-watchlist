# AIR-622: offline feasibility of the commit-time fence mechanism on SQLite, 29 Nov 2026

**Offline only.** Runnable: `node docs/evidence/identity-evidence/air-622-fence-feasibility-2026-11-29.mjs` (real SQLite through the `sqlite3` CLI with `PRAGMA foreign_keys=ON`, the suite's D1 stand-in; no network, no credential, no production access; the script asserts every result below and exits non-zero otherwise). It checks the **mechanism**, not the delivered writers, and it is **not D1 certification**: the project has no Miniflare or workerd harness, and a scratch D1 database would be a production-account write that is not authorized. Context: [ADR 0227](../../adr/0227-commit-time-compatibility-fence-for-identity-evidence-writers.md) (Proposed at the time of the run; subsequently Accepted on 29 Nov 2026).

## Mechanism

- A **witness** table whose `unconsumed` column carries `CHECK(unconsumed=1)` and `REFERENCES guard(id) DEFERRABLE INITIALLY DEFERRED`, with `guard` kept empty. A witness row therefore violates a foreign key at all times, and SQLite checks a deferred violation **at COMMIT**: any transaction that ends with a witness row fails and rolls back. (Suggested by the independent review of #1118; the first draft's final Worker assertion was not a database invariant.)
- The boundary trigger raises unless a witness with the exact effect tuple exists, then **deletes it inside the trigger**. The effect is an exact column tuple (`c1..c4`, no delimiter-joined string and no hash function): for a history insert `(observation_key, revision, writer, payload_json)`; for a claim `(film_id, value, json tmdb of provenance_json, '')`.
- Boundaries: `hist` insert routed by the `writer` column with each control writer consulted independently; `fei` (the `film_external_id` shape) insert with `scheme='letterboxd'`, `trusted=1`, `conflicting=0`, `provenance_json.source='ratings_alias_bridge'` and `adr='0184'` (the real claim is an `ON CONFLICT DO UPDATE` upsert, tested in that shape); a gate trigger on the change table that raises unless the pinned trigger definitions (exact `sqlite_master.sql` text) exist.

## Observed (the script prints exactly these)

| Result | Case |
| --- | --- |
| ABORT | old history batch, no witness, writer `pending` (no row written) |
| COMMIT | compatible batch (evidence, witness, history); the witness is consumed |
| ABORT at COMMIT (FOREIGN KEY) | witness inserted, no guarded statement (the orphan) |
| ABORT at COMMIT (FOREIGN KEY) | the same orphan together with an unrelated write |
| ABORT | replay without a new witness; a witness for another payload; a stale control generation; a missing evidence key |
| COMMIT | owner step with E2c `off` and policy writer (not gated) |
| ABORT / COMMIT | owner step with E2c `on`: no witness aborts; two keys present commits; a missing second key aborts |
| ABORT | old claim batch (scheme `letterboxd`, bridge provenance) with no witness; a claim witness for another film |
| ABORT | the real claim upsert over an existing bridged key without a witness |
| COMMIT | merge transfer of a previously bridged LID (`trusted=0` copy, delete source, restore trust) and a copy onto a Film already holding the key (the regression of the second review); a `trusted=0` insert is not a claim |
| ABORT (CHECK) | witness shape violations: evidence mode with no key, exempt mode with a key, second key without the first |
| COMMIT | compatible rooted and rootless claims; another external-id writer (other provenance source); receipt-only settlement `pending` to `applied` (not gated) |
| COMMIT / ABORT | activation row with the pinned trigger definitions commits; after a same-name trigger with another body, or removal, it aborts |

## Residual assumptions (not shown by this run)

1. D1 runs a `batch` as one SQLite transaction and honours a schema-level `DEFERRABLE INITIALLY DEFERRED` foreign key: the D1 documentation states that outstanding foreign key violations fail the transaction at its end ([foreign keys](https://developers.cloudflare.com/d1/sql-api/foreign-keys/)), but this exact schema form is not verified on D1 here. **Offline implementation acceptance must run it on the project's D1 stand-in and, as a separate owner-authorized step, on a scratch D1 database before any apply.**
2. Statements that discard deferred violations (`PRAGMA defer_foreign_keys = off` in the same batch) are not used by any fence-aware path; code that predates the fence cannot know the witness table.
3. If assumption 1 failed on D1, the smallest safe alternative is a witness-less boundary: a per-batch generation bump of the control row inside the guarded statements (compare-and-swap on `identity_evidence_writer.generation` in the trigger), which consumes a unique token without a surviving row; it needs its own feasibility run.
