# AIR-622: concept brief, commit-time compatibility fence for the three writers (28 Nov 2026)

**Status:** concept for owner direction. Nothing implemented, no GO, no production write. Returns the review of #1108 (second hold): report-level proof of gate 3 is impossible, so enforcement must live in the commit.

## Finding

Neither a lease, a generation, a version tag nor a timeout can fence code that predates it: an old invocation can start before the deployment, acquire or renew a lease later, and commit a domain change with no evidence row. Only the database sees every commit, whatever version made it. D1 `batch` is atomic, and a trigger that aborts a statement rolls the whole batch back.

## Existing mechanisms checked

- Discovery commits (`src/discovery-authority.js`): fenced on generation read at commit and a live 90 s lease; no executing version is recorded. Not a fence against older code.
- E2b claims (`src/canonical-letterboxd-claim.js`, `src/identity-evidence-writer.js` bridge helper): fenced by the Film/Person domain, no lease at all.
- E1 ledger triggers (`film_identity_evidence_*`) constrain the evidence table only, never the domain tables.
- No existing D1 guard makes a domain write depend on the writer state or an evidence row.

## Option A (recommended): evidence-first batches plus domain triggers gated by the control row

One forward migration adds, per domain table written by the three paths (decision history/decision CAS for E2a; owner intent receipt and decision CAS for E2c; the claim write for E2b), a `BEFORE` trigger that `RAISE(ABORT)`s when `identity_evidence_writer` for that writer is `pending` or `on` and the evidence row for that exact change (keyed by the existing evidence key) is not already present in the transaction. The three compatible writers insert the evidence row **before** the domain statement (today it follows it). An older invocation inserts nothing, so its whole batch aborts, even if it began before the deployment or renewed a lease afterwards. While the control row is `off` the triggers are inert, so the migration changes no behaviour.

- Red/green proof (offline, D1 test harness): older batch shape against `pending` aborts and leaves no row (red); current batch commits with its evidence (green); `off` commits as before; interrupted `pending` and `break` return the system to `off` without a stuck fence.
- Cost: a migration (apply is a separate L3), three code paths reordered, the eligibility predicate must be expressible in SQL (drift risk: restrict the trigger to a narrow, testable subset, for example the `verified` statuses and the claim, and keep the Worker plan authoritative), and ADR 0215 decision 4 amended (its drain proof becomes this fence, which is stronger).
- Rollback: forward migration dropping the triggers; while a writer is `pending` or `on`, a code rollback to a pre-writer version would be aborted by the fence, so recovery is `deactivate` or `break` first (state `off` disables the triggers), then rollback.

## Alternatives

- **B, fence only the shared Discovery fence statement:** covers E2a and E2c, not E2b; still needs a migration. Rejected as incomplete.
- **C, no fence, weaker claim:** coverage claimed only from the first fenced commit observed per key, never as "drained"; no migration, but the product statement of ADR 0215 decision 4 changes. Owner decision.
- **D, version tagging or logging:** not enforcement; rejected.

## Gate 4 and scope evidence found (read-only, 28 Nov 2026 about 21:15 UTC)

- **Audit log:** `GET /accounts/{id}/logs/audit?since=&before=&cursor=&direction=asc` returns `scripts.versions|create`, `scripts.deployments|create`, `scripts.schedules|update` events with times; a probe over 26-28 Nov paged 4,000 events (cap of the probe, dominated by `database.query` and telemetry reads) and showed 58 deployment creates. It is usable to reconcile deploys and rollbacks against the CI sequence if filtered and paged to exhaustion with a stated retention check. Not yet reconciled here.
- **Content:** `GET /workers/scripts/iptv/content/v2` returns the current script (multipart, about 18.7 MB at this time). Direct content evidence pinned to the single active deployment is feasible (hash the served bytes and the markers of the three writers); it is not assumed equal to the etag.
- **Workflows:** per the Workflows event documentation an `errored` end is not in-flight work. The 43 old `iptv-producer` errored instances are classified out of scope only if the restart path is shown to be guarded; no restart or termination is authorized or done.

## Decision requested

Direction between A (recommended) and C. No activation GO is requested.
