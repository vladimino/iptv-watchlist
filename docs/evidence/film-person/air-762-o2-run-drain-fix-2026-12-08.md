# AIR-762: run-loop drain fix (per-batch re-snapshots measured ≈24 min/pass in production)

Dated record of the third execution pause under [AIR-762](https://trello.com/c/86deliDI) and the offline loop fix it produced. **Continuation needs a new owner GO on the new pin; no further production write is authorized by this record.** Earlier pauses: [overload pacing/retry](air-762-o2-overload-retry-2026-12-07.md), [write-path classification](air-762-o2-write-overload-classification-2026-12-08.md).

## What happened (read back live, sanitized)

Seed completed under pin `2626e52d…` (57,803/57,803, missing 0; evidence records written 0, confirming no mappable typed legacy keys; two repair batches by claim-gap probe). The post-seed preflight (state-dir saved: baseline + facts) reported **844 ready merges, 0 splits, every blocker class 0**, competing claims 0, all validation-SQL counts 0, lossless counts (aliases 57,464, credits 116,650 — identical to the legacy authority). `--run --max-passes 150` was then launched and measured live: **40 merges in 48 minutes, then 60 by deliberate stop** — roughly 24 minutes per 20-unit pass, i.e. an estimated 10–17 hours for the remaining ~784 units. The process was healthy (no writer refusals; merges committed steadily); the cost is structural: each pass re-read one full consistent snapshot (order of 350 paced reads at 2,000-row pages over REST) and recomputed the full plan over all 57,803 records, to apply only the next 20 units.

The run was stopped deliberately (owner choice on the card, 08.12.2026) with 60 merges durable in the ledger; a rerun under any later pin resumes from the recomputed plan by construction (finished units leave the plan; a replayed unit is the writers' proven `already` no-op).

## The fix (this PR, offline only)

`runPasses` now **drains every ready batch of one immutable plan** (via the existing `cursorOf`/`nextBatch` cursor contract) before re-snapshotting, instead of one batch per snapshot. Safety is unchanged by construction, and is the point reviewed:

- Ready units of a single plan are pairwise disjoint in Persons: at most one split unit per Person (further parts are `remainingAfter`, planned next cycle), and a merge over a Person that still spans two humans is `blocked_by_split`, never ready.
- Chained merge steps and split follow-ups appear only in the next recomputed plan — exactly what the fresh snapshot per drain cycle exists for.
- Every writer call still re-reads live revisions (`liveRevisions`) and fences its complete neighbourhood, identity, claims and Film verification in its own batch; any concurrent change (including standing writers) surfaces as the existing precondition/revision refusal → recompute path, never as a wrong commit. A second refusal of the same unit still stops as `writer_refused_repeatedly`; merge/split commits are still never retried automatically.
- The causal delta is unchanged: a cycle starts from the delta against the saved baseline when it has ready units, otherwise the full plan; the terminal condition (`done` only on a complete full plan with no ready units in a fresh snapshot) is unchanged. `--max-passes` now bounds snapshot cycles (drain, chained follow-up, delta catch-up), not batches.
- Snapshot/identity/authority/acceptance semantics are untouched; no new state, checkpoint or census. The pre-existing offline proofs (lost-response resume, delta-after-completion, owner blocker, lossless validation, writer no-retry) pass unchanged on the new loop, which is itself the regression evidence that draining preserves outcomes.

New pin: SHA-256 `082a7438d06da0908f5ef91cee1be4915e588535151b623ff0adaf1d09d45aa3`, Git blob `afddcfcdaf58774831564468936a65ed1ad443df`, 50,885 bytes.

## Continuation this prepares (needs new owner GO on the new pin)

From the actual paused state (re-read with `--status` first; merges 60 at the deliberate stop, baseline/facts already saved in the state dir from the post-seed preflight and still valid — merges do not change record-keyed facts):

```
node scripts/canonical-person-o2-production.mjs --target iptv --status
node scripts/canonical-person-o2-production.mjs --target iptv --run --confirm run --operator-sha256 082a7438d06da0908f5ef91cee1be4915e588535151b623ff0adaf1d09d45aa3 --at <UTC-ISO> --state-dir <STATE_DIR> --max-passes 150
node scripts/canonical-person-o2-production.mjs --target iptv --validate --state-dir <STATE_DIR>
```

Expected: one baseline drain applies the remaining ready batches back-to-back (each unit still individually fenced), a small number of follow-up cycles cover chained steps and causal-delta arrivals, then final validation at a fresh watermark. A writer-commit overload still stops as `writer_refused` and resumes on rerun, by design. Rollback stays the ledger; no authority flip in O2.

## Documentation impact

Updated: [reconciliation runbook](../runbooks/canonical-person-reconciliation.md) (`--run` bullet: drain semantics and measured cost), the operator header, this evidence record and both evidence indexes. No schema change, no ADR change, no Mermaid change.
