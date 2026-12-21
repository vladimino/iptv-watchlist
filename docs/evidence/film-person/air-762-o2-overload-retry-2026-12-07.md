# AIR-762: O2 operator overload pacing/retry fix and paused production state (7 Dec 2026)

Dated record of the execution pause under [AIR-762](https://trello.com/c/86deliDI) and the offline reliability fix it produced. **No production write beyond the seed batches below has happened; no further production execution is authorized by this record** — continuation needs a new owner GO on the new pin.

## What happened in production (read back live, sanitized)

After the owner's GO on pin `02140f5f…` (PR [#1339](https://github.com/vladimino/iptv-watchlist/pull/1339), merged `76bb2f8a`, post-merge CI/CD green including Deploy):

1. `--status`: schema ready, `canonical_person_authority` `legacy`/0, Film/Person `d1`/`open`/2, legacy Persons 57,803, shadow records 0.
2. `--preflight` (read-only, watermark `2026-12-07T20:27:34.872Z`): records 57,803, proven humans 56,239, **ready 1,555 merge units**, `continuationRequired` 0, `pendingOwnerSame` 0, `blockedBySplit` 0, `unproven` 0, issues 0; candidates 278 (`same_name` 223, `name_only` 55); competing claims 720 (computed, pre-merge); typed legacy keys for unshadowed records 0; validation SQL all 0. No owner-disposition blocker at preflight.
3. `--seed`: stopped three times, each `request_failed` with `retry:false`, at exactly 3,000 seeded records (claims 2,996, merges 0, legacy counts unchanged, authority untouched). Isolated diagnosis through the same transport composition reproduced the failure on the page read after four fast batches: `D1 DB is overloaded. Too many resources consumed within a 10 second window.` The paged id read alone passes all 57,803 rows; the cause is request tempo against D1's 10-second overload window, with the operator's `retries: 0` transport turning the first rejection into a stop. Partial seed state is consistent and resumable: every committed batch was atomic and idempotent, no merge has run, and no baseline/state-dir was created yet.

## The fix (this PR, offline only)

Coordinator direction on the card (07.12.2026): variant A as a routine reliability fix inside the agreed O2 — not supervisor pacing (B), which holds connections open and treats the symptom.

- **Transport pacing (operator-local only; the shared adapter in `scripts/d1-backfill.mjs` is untouched):** every request start is paced to a minimum interval (75 ms); READ requests (GETs and SELECT bodies) retry transient failures — network throw, HTTP 429/5xx, or an explicit `overloaded` message even at HTTP 200 — with bounded exponential backoff (8 retries). Write requests are never retried at this layer.
- **Seed batches only:** an explicit overload rejection retries the identical atomic, idempotent batch with bounded backoff (5 retries); the typed-evidence seed writer (one atomic replay-proven batch per record) retries the same way. Any other error keeps the existing named stop. Merge/split writer commits are **never** retried automatically — an ambiguous outcome stays `writer_refused` + readback, exactly as before.
- **Seed resume shape:** pass 1 selects only records with no `person_record` yet (indexed `NOT EXISTS` on the record PK), so a resume does not re-pay no-op batches over the seeded prefix; pass 2 keeps repair semantics for partially filled facts via a per-batch probe counting exactly the rows the repair statements would insert or re-derive (same bounds/source derivation as `legacyFactsStatements`, same any-source suppression as `mirrorStatement`, shared `holderSql` for claims). The final completeness count and the typed-evidence pass are unchanged; no checkpoint table was introduced.
- **Cost shape for `--run` (from the preflight numbers, no new census):** one pass re-reads a full snapshot (order of 350 paced reads at 2,000-row pages) plus ≤20 units of writer reads; 1,555 ready units / 20 ≈ 78 baseline passes — tens of thousands of paced requests (pacing floor alone: tens of minutes). Pacing applies there identically via the fetch wrapper; no re-architecture was introduced.

Offline proof (`tests/canonical-person-o2-production.mjs`, new section): read overload at HTTP 503 and at HTTP 200 retry then succeed; network-throw read retry; bounded exhaustion (exactly `READ_RETRY_DELAYS.length + 1` attempts); write requests sent exactly once; seed batch overload retries twice with `[1000, 2000]` backoff and completes, including repair of a pre-admitted record's missing alias/credit (the 3,000/57,803 shape at fixture scale); non-transient batch failure stops after one attempt; a merge commit rejected as overloaded is attempted exactly once (`writer_refused`, nothing committed); the pre-existing lossless/idempotence/delta assertions are unchanged and green.

## New pin and the GO this prepares

`scripts/canonical-person-o2-production.mjs`: SHA-256 `3837189e578fdc69dccca9aa2b8b91bca7940c3343272f72540618e60d9b0890`, Git blob `038e97565de282bb7a1af03d92399f414e4c77ff`, 49,239 bytes. `--seed`/`--run` with the old pin now refuse (`operator_sha256_mismatch`) by design.

Continuation, after independent review, CI/CD, merge and a **new owner GO on this pin**, from the actual paused state (3,000/57,803 seeded):

```
node scripts/canonical-person-o2-production.mjs --target iptv --status
node scripts/canonical-person-o2-production.mjs --target iptv --seed --confirm seed --operator-sha256 3837189e578fdc69dccca9aa2b8b91bca7940c3343272f72540618e60d9b0890 --at <UTC-ISO>
node scripts/canonical-person-o2-production.mjs --target iptv --preflight --state-dir <STATE_DIR>
node scripts/canonical-person-o2-production.mjs --target iptv --run --confirm run --operator-sha256 3837189e578fdc69dccca9aa2b8b91bca7940c3343272f72540618e60d9b0890 --at <UTC-ISO> --state-dir <STATE_DIR> --max-passes <ceil(ready/20)+100 from that preflight, minimum 100>
node scripts/canonical-person-o2-production.mjs --target iptv --validate --state-dir <STATE_DIR>
```

Expected: seed ends `missingAfter: 0` (pass 1 only the missing tail; pass 2 repairs only gapped batches, expected near-zero); the post-seed preflight re-states classifications at the seeded watermark (any new blocker is an owner disposition before `--run`); `--run` ends `done:true` only with a complete full plan and green final validation, otherwise `done:false` with the blocker report; `--validate` independently re-proves claims parity, zero validation-SQL violations and lossless facts against the saved baseline facts. Rollback stays the ledger; no authority flip in O2. Stop conditions: the [reconciliation runbook operator section](../runbooks/canonical-person-reconciliation.md#the-o2-operator-air-762-preparation-dormant) as updated by this fix.

## Documentation impact

Updated: [reconciliation runbook](../runbooks/canonical-person-reconciliation.md) (pacing, seed passes, run cost shape), [Canonical Person reference](../../reference/domain/canonical-person.md) (one pacing sentence), this evidence record and both evidence indexes. No schema change, no new ADR (the fix implements the already-Accepted ADR 0236/0242 contract and the coordinator's reliability direction on the card), no Mermaid change.
