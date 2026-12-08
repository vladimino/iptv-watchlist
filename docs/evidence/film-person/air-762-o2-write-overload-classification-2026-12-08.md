# AIR-762: write-path overload classification fix (seed paused at 21,500/57,803)

Dated record of the second execution pause under [AIR-762](https://trello.com/c/86deliDI) and the offline classification fix it produced. **No production write beyond the seed batches described here has happened; continuation needs a new owner GO on the new pin.** The earlier pause and pacing fix are recorded in [air-762-o2-overload-retry-2026-12-07.md](air-762-o2-overload-retry-2026-12-07.md).

## What happened (read back live, sanitized)

Under pin `3837189e…` and the owner's GO, `--seed` (pass 1, missing-only) advanced in successive invocations — 3,000 → 17,000 → 19,000 → 20,000 → 21,500 of 57,803 records (claims track records minus native-collision gaps; merges still 0; legacy counts and both authority markers unchanged in every readback) — and stopped each time as `seed_write_uncertain` (`retry:false`, `writes:null`). Progress per invocation shrank (14,000 → 1,500 → 1,000 → 1,500), so rerun-babysitting alone was not converging acceptably.

Root cause, isolated with the operator's own transport: the failing call is the seed **write batch**, and D1's overload refusal on the write path is presented by the shared adapter as `D1Error(kind='write_uncertain', status=<429|500|502|503|504>, message='A write request answered HTTP …; its outcome is unknown…')` — no `overloaded` text. The operator's `isOverloadError` recognized only the read-path presentations (overload text, HTTP 429/503), so these write overloads were never retried and stopped the run. A diagnostic replay of the exact failing chunk's statements (idempotent seed batch) succeeded, confirming no data-specific failure: the chunk's data checks (missing-film credits, alias bounds/JSON) were all zero. This is the same proven 10-second overload window as the read path, in its write-path envelope.

## The fix (this PR, offline only)

Operator-local, seed layer only — the shared adapter is untouched and merge/split commits remain never retried automatically:

- `isOverloadError` additionally recognizes the write-path presentation: `kind==='write_uncertain'` with HTTP status 429/500/502/503/504 (any level of the cause chain, bounded). The seed batch and the typed-evidence seed writer — both atomic batches of proven-idempotent statements — retry that presentation with the existing bounded backoff; every other error keeps the existing named stop. A committed-but-unacknowledged seed batch replays as a no-op by construction (the same replay proofs as the writers).
- Tests: unit asserts for the write_uncertain presentation (true) and a 400 statement failure (false) alongside the existing wrapped-cause asserts; the seed-batch overload fixture now throws the message form first and the write_uncertain form second, both retried (`[1000, 2000]`), then completes with repair semantics intact. Unchanged: lossless validation, idempotent rerun, delta, owner-blocker and writer no-retry proofs.

New pin: SHA-256 `2626e52da54bc568507cab80cd446064ec169329990ee0c4481f46afe19ec51c`, Git blob `d23edc5d8eda2ce164826d6692526e44339a4ffa`, 49,766 bytes. Runbook seed bullet updated to name the write-path presentation.

## Continuation this prepares (needs new owner GO on the new pin)

From the actual paused state (re-read with `--status` first; counts above are dated):

```
node scripts/canonical-person-o2-production.mjs --target iptv --status
node scripts/canonical-person-o2-production.mjs --target iptv --seed --confirm seed --operator-sha256 2626e52da54bc568507cab80cd446064ec169329990ee0c4481f46afe19ec51c --at <UTC-ISO>
node scripts/canonical-person-o2-production.mjs --target iptv --preflight --state-dir <STATE_DIR>
node scripts/canonical-person-o2-production.mjs --target iptv --run --confirm run --operator-sha256 2626e52da54bc568507cab80cd446064ec169329990ee0c4481f46afe19ec51c --at <UTC-ISO> --state-dir <STATE_DIR> --max-passes <ceil(ready/20)+100 from that preflight, minimum 100>
node scripts/canonical-person-o2-production.mjs --target iptv --validate --state-dir <STATE_DIR>
```

Expected: seed ends `missingAfter: 0` in one invocation (pass 1 rides write overloads with backoff instead of stopping); post-seed preflight re-states classifications at the seeded watermark; `--run` ends `done:true` only with a complete plan and green final validation (writer commits that hit overload still stop as `writer_refused` and resume on rerun — by design, unchanged). Stop conditions otherwise as in the runbook.

## Documentation impact

Updated: [reconciliation runbook](../runbooks/canonical-person-reconciliation.md) (seed bullet), this evidence record and both evidence indexes. No schema change, no ADR change (implements the coordinator's already-approved reliability direction on the card), no Mermaid change.
