# Events C2: concrete E2 (scratch measurement) and E3 (delta import) envelopes (AIR-720, prepared, not executed)

These are the two concrete boundary packages of the [C2 envelope](events-c2-envelope.md) that need no quiescence: **E2**, the provider measurement of Event staging on an isolated scratch D1 database (P5), and **E3**, the delta import that resumes the completed online import. **Nothing here is authorized.** Each boundary needs its own exact owner GO naming the checkout, the pins printed at that checkout and the values below, and stops at the first failed readback. 0074 is applied and accepted ([evidence](../evidence/d1-migration/air-720-0074-apply-2026-12-13.md)); E1.2 (the admission carrier) waits for its own number and is outside both boundaries. Window times are Europe/Madrid with UTC where it matters.

## E2: provider measurement on isolated scratch

**Purpose.** ADR 0240 decision 7 requires the D1 batch bounds to be measured on the provider, and `STAGE_BATCH_STATEMENTS` and `STAGE_DEFAULT_CALLS` are provisional until then. The measurement replaces them before live staged publication. It touches **no production resource**: production is refused by account id, database id and name.

**Not a production operation.** Production is neither read nor written. The Cloudflare account is touched by the scratch database lifecycle only, and the production-target sentence of the C2 envelope does not apply to this boundary.

| Item | Value |
| --- | --- |
| Tool | `scripts/events-staging-measure.mjs --provider` (the preflight of #1486 is part of it) |
| Scratch identity | **To be named by the owner in the GO**: exact account id, database uuid and database name, none equal to the production account `PRODUCTION_ACCOUNT_ID`, database `3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb` or name `iptv` |
| Provisioning | By the owner (or an explicitly named operation in the GO), never by the harness: a fresh D1 database carrying the real chain 0001 to 0074 (`migrations/` at the GO checkout; 0074 is the numbered staging carrier) with the authority row at `d1`, generation 1. The harness refuses a database that lacks either |
| `--expect-schema` | `74` |
| Credentials | `EVENTS_STAGING_SCRATCH_ACCOUNT_ID`, `EVENTS_STAGING_SCRATCH_API_TOKEN`, `EVENTS_STAGING_SCRATCH_DATABASE_ID`, `EVENTS_STAGING_SCRATCH_DATABASE_NAME` from the operation approval, never printed; a token scoped to the scratch database only where Cloudflare allows it, revoked after the run |
| Proposed hard limits | `--max-requests 2000 --max-statements 12000 --max-bound-values 800000 --max-request-bytes 16000000 --max-seconds 600` |

**Basis of the proposed limits (dated, an offline fixture, not a provider measurement).** The default offline run of the same code path (refs 1001, 5000 and 20000, fills 1, 50, 200 and 450; 28 cases) sent 996 requests, 5,698 statements, 377,026 bound values and 7,765,978 request bytes in 10.4 s; the largest single case sent 480 requests, 2,887 statements, 270,564 bound values and 5,161,994 request bytes. The proposal is about twice the whole-run figures: the budget is a hard stop enforced before each request, not a target, and a provider run has no retries. The owner may lower them; a lower budget ends the run `incomplete` rather than unsafe.

```bash
node scripts/events-staging-measure.mjs --provider \
  --confirm-scratch <scratch-database-name> \
  --approved-account <scratch-account-id> --approved-database-id <scratch-database-uuid> --expect-schema 74 \
  --max-requests 2000 --max-statements 12000 --max-bound-values 800000 --max-request-bytes 16000000 --max-seconds 600
```

| Step | Operation | Readback and holdpoint | Stop |
| --- | --- | --- | --- |
| E2.0 | `node scripts/events-staging-measure.mjs` offline on a clean checkout at the GO commit | exit 0, every case `complete`; the report is the fixture the provider run must reproduce | any failure |
| E2.1 | Scratch preflight inside `--provider` (one unretried, write-free provider GET) | the provider's own record equals the approved account, id and name; `schema_contract` is 74; authority `d1`/1; the harness refuses production and any mismatch before a measured request | any refusal: nothing measured |
| E2.2 | The measured cases (the harness cases of the staging runbook) | each case `complete` with the provider's `meta.rows_read` / `meta.rows_written` (index writes included), the largest accepted batch and the statement-size limits recorded | a budget refusal before a dispatch or an uncertain write is a typed `incomplete` and stops the sequence; it is not retried |
| E2.3 | Record | dated aggregate evidence (limits used, per-case accounting, bounds confirmed or the lower bound found, the GO link; never tokens) and the Controller's acceptance; then the provisional constants are replaced by an ordinary reviewed PR before any live staged publication | constants not replaced: C2 does not start |
| E2.4 | Release | the scratch database is deleted or kept by an explicit owner decision; the scratch token revoked | token still live |

**Abort and recovery.** The run writes only to the scratch database. An unknown write outcome is read back against the scratch database, never re-sent; deleting and re-provisioning the scratch database is the owner's reset. Nothing a C2 step later depends on changes.

## E3: delta import (resume, not a second baseline)

**Purpose.** The online import completed (AIR-795: pass 3, 2,181 manifest objects accounted, parity `ok`; [evidence](../evidence/events/air-795-events-online-import-2026-12-09.md)) and AIR-928 has since retired 44 records, keys and manifest rows. E3 brings the D1 archive back to parity with the live `events/items/` prefix ahead of the C2 window, so the final fenced pass of E4.3 finds almost nothing. Legacy writers keep running; the authority stays `r2`/0; archive rows stay hidden; there is no quiescence, no final pass and no switch.

**Production target.** Every command below targets production D1 `iptv` (UUID `3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb`, identity re-verified by the operator) and reads R2 `events/items/` only (plus the one removal-queue document for `--legacy-link`). The operator is `scripts/events-history-import-production.mjs`; its composite digest is the value `--pins` prints at the GO checkout (the table in the [import runbook](events-history-import.md) is intermediate). Credentials come only from the local `D1_BACKFILL_*` and `R2_SNAPSHOT_*` environment, never printed. The general form is:

```bash
node scripts/events-history-import-production.mjs <command> --target iptv --confirm <command> --operator-sha256 <composite> --go <recorded owner GO link> [bounded flags]
```

Read-only commands (`--pins`, `--status`, `--measure`, `--decisions`, `--parity`, `--legacy-link`, `--readiness`) need no confirm. Per-invocation bounds are the driver's: `--max-rows` default 250 (hard cap 1,000), `--page-size` default 200 (cap 500), zero retries, 30 s per request, one sweep call per invocation resumed with `--after <next>` and `--carry-file <previous --out-file>`.

| Step | Operation | Authority | Readback and holdpoint | Stop |
| --- | --- | --- | --- | --- |
| E3.0 | `--pins` on a clean checkout at the GO commit | read | digests equal the pins of the exact approved boundary named in the GO (the historical table is not the reference); `git status` clean | any difference |
| E3.1 | `--status` | read | exact target identity; schema at least 74; authority `explicit_r2` at generation 0; manifest counts equal what the GO expects from the accepted evidence and the AIR-928 cleanup; no open exception or conflict beyond the recorded dispositions | mismatch |
| E3.2 | `--measure` only where a concrete reason exists (a new object class, or counts that differ from the GO's expectation) | read GO | aggregates reviewed against `INLINE_MAX_REFS` 1,000, `INLINE_MAX_SOURCES` 100, `INLINE_MAX_DETAILS_BYTES` 90,000 and `FIELD_BYTES` 80,000; an exceeded bound is an owner decision, not an overwrite. Event staging (0074) is installed, so an oversize Event is no longer refused whole, but the import mapper still reports it as an exception for the owner | bound exceeded without an owner decision |
| E3.3 | `--listing --kind verification`, resumed to a complete pass | GO | the pass summary lists `new`, `changed` and `absent` counts against the retained manifest; objects written behind the cursor are expected here | `absent` without an owner decision (absent keys are never dropped) |
| E3.4 | Bounded `--read` then `--apply` invocations under the **existing exact-etag dispositions** | GO | verdict `continue` resumes with `after` and the carry file; `relist` runs a verification listing and sweeps again; `done` proceeds; a changed object is applied only as a lawful revision or becomes a named exception, never an overwrite | verdict `stop` (a same-etag digest move: no retry); the same keys unresolved after two relists; `owner_decision` (read `--decisions`, the owner names the exact key and etag) |
| E3.5 | `--legacy-link --queue-file <local copy of enrichment/removal-rating-lookups.json>` (one read-only GET) | read GO | `settled` true; a `match` lists the owed attach for an owner decision, it is not attached here | any `match` |
| E3.6 | Closing verification pass: `--listing --kind verification` after the last delta has been applied, then both sweeps | GO | one complete pass with `new = changed = absent = 0` and both sweeps `done` with `openExceptions = 0`. The first listing of a delta is **not** this pass: a delta is processed first, then a fresh pass must come back zero | any non-zero count: process it and run a new closing pass |
| E3.7 | `--parity` then `--readiness --legacy-link-file --parity-file --out-file` | read | parity `ok` with every manifest object accounted; `ready: true` (`accepted: false` is expected, it needs the E4.3 final pass) | any mismatch: stop for a report, nothing is repaired |
| E3.8 | Record | n/a | dated aggregate evidence (pass summaries, verdicts, counts, the GO link; never keys, etags or bodies) and the Controller's acceptance | evidence not accepted |

**Stop conditions, abort and recovery.** Pins, target, schema or authority mismatch; a bound exceeded; verdict `stop`; absent keys, an open exception or a conflict without an exact-etag decision; a `--legacy-link` match; a parity mismatch; or `writeState: unknown`, which is reconciled with `--status` and never blind-retried. The import is invisible and additive before any switch: committed listing pages and dispositions persist, the driver deletes nothing, and a stopped run resumes from the manifest facts.

**Boundary with C2.** E3 does not replace the E4.3 final fenced pass: that pass runs after admission is closed and the legacy writers are drained, and it must also come back `new = changed = absent = 0`. Entries created after E3 are expected and are the reason the final pass exists. No other importer, disposition, exception or cleanup operator runs between E4.3 and E4.5.

## What the owner decides

The scratch identity and its provisioning (E2), the lower or approved measurement limits (E2), and the two exact operation approvals (E2 and E3), each naming checkout, pins and values. No design choice is open; the proposed E2 limits are engineering defaults the owner may lower. This page grants no schema apply, provider request, listing, import pass, drain, switch, flag, Task, Access change, deletion or backfill.
