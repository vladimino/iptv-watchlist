# AIR-720 E2.2: failed scratch measurement, 14 December 2026 (STOP, not accepted)

Aggregates only: no keys, ids, bodies, SQL or credentials. Executed under the recorded owner GO of the [AIR-720 card](https://trello.com/c/yO6f8omz#comment-6b202933673d48fed58b03fc) for [events-c2-e2-e3-envelopes.md](../../runbooks/events-c2-e2-e3-envelopes.md). **Historical measurement, not runtime authority.** The Controller recorded the outcome as "E2.2 STOP accepted, measurement NOT ACCEPTED"; E2.1 (provisioning to v74, `d1`/1, empty) stays PASS.

## Boundary

| Item | Value |
| --- | --- |
| Target | scratch D1 `iptv-air703-scratch` in the production account (owner-approved same-account opt-in); the production database is refused unconditionally |
| Credential provenance | the shared `D1_BACKFILL_API_TOKEN`, chosen by the owner for E2.1 to E2.4 under the application-level guards of the harness; no dedicated scratch token exists, none was revoked |
| Command | the `--provider` form of the runbook, limits 3,000 requests, 45,000 statements, 3,700,000 bound values, 75,000,000 request bytes, 2,700 s |
| Result | exit 1, status `failed`, stopped at `harness`; preflight (identity, schema 74, `d1`/1, empty namespace) passed |

## What was measured

6 of 28 cases completed, all at 1,001 references (interrupted and resumed; resumed and finalized; visible replay; reader first page; reader continuation pages; one removed film rated in one atomic mutation), then one entry `harness failure` with `error: event_record_unavailable`.

| Item | Value |
| --- | --- |
| Requests dispatched | 125 (123 SQL, 1 metadata, 1 further attempt that did not complete) |
| Statements / bound values / request bytes | 632 / 42,562 / 880,713 |
| Provider `rows_read` / `rows_written` (index writes included), proven responses only | 160,883 / 9,047 (the six completed cases sum to 111,896 / 3,016) |
| **Attempted** maxima (counted before sending) | 52 statements in a request, 98 bound values in a statement, 95,623 bytes in a request |

The attempted maxima are **not** acknowledged accepted maxima: the harness raised them before the request that failed was sent. The failed dispatch has unknown provider accounting and is not billed-zero; the totals above therefore do not claim to include it.

## Root cause: not established

Saved receipts hold no cause (`measure.err` carries only a runtime warning). By code order the throw is a setup publication seeding the next fill case, outside a measured case, and the shared Store normalizes every unrecognized provider error to `event_record_unavailable`, so the original category (a transient status, a provider refusal, a malformed envelope) was lost at that boundary. This is an observability gap, not a proven provider limit; no retry, reset or live read was made. The scratch database now holds partial measurement data and is retained untouched until an owner disposition.

## Follow-up

The boundary (`scripts/events-d1-http-env.mjs`, `scripts/events-staging-measure.mjs`) now keeps a sanitized, bounded record of every failed dispatch, requires positive acknowledgement before an accepted bound, and every terminal result carries the operation-wide summary and per-case acknowledged maxima; see "Failed-dispatch diagnostics and the output contract" in the runbook. The attempted maxima of this historical run (52/98/95,623) were never acknowledged bounds. `STAGE_BATCH_STATEMENTS` 50 and `STAGE_DEFAULT_CALLS` 60 stay provisional. A new E2.2 needs a separate GO after delivery of the diagnostic and an independently accepted clean v74 `d1`/1 scratch.
