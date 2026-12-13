# Events staging: apply preparation, offline measurement and recovery (AIR-720; 0074 apply historical, measurement not executed)

Prepared for the owner-assigned admission number **0074** ([ADR 0240](../adr/0240-events-are-d1-owned-relational-facts.md) decision 7). **The 0074 apply has run and is independently accepted; the apply procedure below is historical and no repeat is authorized** ([evidence](../evidence/d1-migration/air-720-0074-apply-2026-12-13.md), under its own exact owner GO). **Nothing else here is authorized**: no provider measurement, no activation, no scheduler. The former staged carrier is now the numbered file (applied, see above) [`migrations/0074_event_generation_staging.sql`](../../migrations/0074_event_generation_staging.sql) (the carrier section is the retired staged file byte for byte, git blob `fdb8517f3bf2ad8ef2e975bc63af614f384ada72`); the live predecessor check is part of technical admission; the owner's exact apply approval is required before execution, not before routine delivery. The migration registry is **not** a live pin: the predecessor is read from `schema_contract` immediately before numbering.

## What can be run today (offline only)

```bash
node tests/event-generation-staging.mjs
```

The fixtures: carrier apply and refusal, the fenced incarnation (pause before append, claim, delete and reopen the same generation, delayed append, delayed finalize, delayed range delete, lost reply, concurrent twins), the counter guard (direct bump, jump, non-advancing key, false seal), the composition contract (first visibility, original and current replay, legal wide mutation, wrong witness), budget and deadline, the reaper query plans, the reader fences, and the apply compatibility fixtures (section 16).

```bash
node scripts/events-staging-measure.mjs --refs 1001,5000,20000
```

The harness runs the real publisher, reader and reaper through the HTTP D1 stand-in against a fake endpoint over scratch SQLite and prints one JSON document: per case `complete`, requests, statements, bound values, request bytes, wall time, and (provider mode only) the provider's `meta.rows_read` / `meta.rows_written`. A case stopped by the hard budget is reported `complete: false` with `stoppedByBudget` and nothing is retried; completed cases are never presented as measurements of an incomplete one. The hard limits are `--max-requests`, `--max-statements`, `--max-bound-values`, `--max-request-bytes` and `--max-seconds` (exit code 2 when exceeded). `--provider` is described in the last section.

## Compatibility with old and new binaries

| Binary | Schema | Behavior | Fixture |
| --- | --- | --- | --- |
| new | no carrier | `stagingSchemaInstalled` is false; an oversize Event is refused whole (`event_inline_bound_exceeded`), nothing written; every inline Event is unchanged | section 1 |
| old or new | carrier applied | the inline path stores byte-identical rows and never writes a stage row; the re-created guards keep every 0059 rule | section 16 (plain and carrier worlds compared row by row) |
| any | partial apply (a trigger dropped, its replacement not yet created) | `eventRecordSchemaVerdict` is not `active`: publication and reads fail closed, nothing is admitted unguarded | section 16 |

The numbered file must keep the five guard names so the 0059 probe still reports `active`.

## Apply (owner-gated; the existing operator, the `v73` window)

The only existing apply mechanism is `scripts/d1-migration-window-production.mjs --window <vNN>`: a pinned manifest of unchanged numbered files, one atomic D1 batch per file with a guard first statement (the exact predecessor) and the version update last, a before/after reference fingerprint, a Time Travel bookmark, `--status` read-only and `--apply` with exact pins (see the [0068 apply plan](prediction-migration-control-0068-apply.md) for the full shape). The window for this file is **`v73`** (base 73, end 74, target 74). Delivering it applies nothing: the `--apply` needs its own owner-approved L3 operation naming the pins below, the exact database UUID and the responsible Controller.

Pins of the prepared package (reviewed pre-merge; the same pinned bytes are verified again after merge and before requesting or using the apply GO; a change to an already approved pinned file requires re-review and a fresh apply GO):

| Pin | Value |
| --- | --- |
| File | `migrations/0074_event_generation_staging.sql`, SHA-256 `467a73706ec04f919f1ec5cabf544b64bf316d41ba21ac418eca0229ef9c9214`, git blob `5741aa2f5546959bebc7e10904e394879cc111a4` |
| Carrier section | retired `staged/event-generation-staging.sql`, git blob `fdb8517f3bf2ad8ef2e975bc63af614f384ada72` |
| Reference | `scripts/d1-migration-window-v73-reference.json`, SHA-256 `9fe814f65f60d26b21cdbc327ea6424c42eedf71f02208c053a57a8009042138` |
| Manifest | `84aef95769fc349108803d8afcc827292615c5dbf036004a28e9ae1eea468a12` (printed by `--window v73` status) |
| Operator | `55cecf69685fc16210b38ce294917b0af7f65a92c90048a1b7bf74a46d3b4f4d` (SHA-256 of `scripts/d1-migration-window-production.mjs` at the reviewed checkout; any edit of the shared operator changes it, so a GO names the value `--window v73` status prints at its own checkout) |

1. The file is the carrier byte for byte behind one exact predecessor guard (a complete version 73, the five 0059 tables, none of the nine staging objects) and followed by the monotonic `schema_contract` bump 73 to 74.
2. `--status` is read-only: chain verified against the reference, the Events authority row, the five tables, zero staging objects, the plan decision. `--apply` re-reads these immediately before the one batch, takes a recovery bookmark first and reads back after it.
3. Readback: version 74, chain verified, the 9 staging objects (`STAGING_OBJECTS`), zero `event_stage` rows, the Events authority marker unchanged, the five re-created guards contain `event_stage`, `eventRecordSchemaVerdict` is `active`, `stagingSchemaInstalled` is true.
4. Recovery: the file adds objects and replaces five triggers. A trigger replaced and not recreated is visible (not `active`, writers fail closed). Restoring a trigger is a forward fix from 0059 verbatim, an owner decision, never an automatic retry. A lost reply is unknown, read back later, never re-sent.
5. Offline proof: `node tests/d1-migration-window-v73.mjs` (manifest, reference, refusals, one apply, lost reply, partial schema) and `node tests/events-0074-package.mjs` (verbatim carrier pin, wrong predecessor, duplicate and partial apply).

### Operator procedure and approval request

Actor: the Executor of the responsible Events stream, with the stream's Controller verifying independently. Credentials come only from the local operator environment as for the earlier windows, never printed. Both commands need the exact production database name and, by the operator itself, the pinned account and database UUID (a name or environment variable alone is never an identity).

```bash
node scripts/d1-migration-window-production.mjs --target iptv --window v73
```

The apply, only under an approved operation naming exactly these pins:

```bash
node scripts/d1-migration-window-production.mjs --target iptv --window v73 --apply --through 74 --start 73 --confirm apply --manifest-sha256 <manifest> --operator-sha256 <operator>
```

Expected status before the apply: `schemaVersion` 73, `chain.verified` true, `facts.authority` the Events marker as it is at that time (r2 at generation 0 before C2), `facts.stageObjects` 0, `plan[74].decision` `apply`. The apply refuses `start_mismatch`, `partial_schema`, `predecessor_unverified`, `baseline_not_inert` and `intervening_write` before any send; a lost or unreadable reply is `write_uncertain` with `fileOutcome` `unknown`, read back later with `--status`, never re-sent.

The recorded 0074 apply approval names the delivered clean checkout commit, the three pins and the operator digest above, the exact production database UUID, the fresh read-only live evidence of version 73 and the verified chain (with its observation time), the responsible Controller, the executor, the one atomic batch, and the stop and recovery rules of the list above. The apply is complete and no repeat is authorized. For a future numbered package, follow the [schema delivery gate](../process/agent-workflow.md#global-d1-schema-delivery-from-migration-0068): deliver the owner-assigned, technically ready package through routine merge and successful CI/CD without another merge GO. If the apply has not already been authorized, request the exact apply GO after delivery and verification of the same pins; it is required before execution. Re-read the live predecessor immediately before the apply. No further owner approval is needed if an existing apply GO, the pins and its preconditions are unchanged (a repository head or an earlier report is not evidence of the live schema). It grants no activation, no flag, no Task and no import or switch.

## Provider measurement (separately gated, not executed)

It needs an owner-approved scratch database, distinct from production by account, name and id. The offline harness above is the fixture and accounting a provider run must reproduce; a provider run additionally records the provider's own `meta.rows_written` (index writes included), the largest accepted batch and the statement-size limits. A hard budget (statements, requests, wall time) is written into that approval and enforced by its operator, not by this document. The cases are the harness cases plus the Prediction details payload once its representation is settled with the integration PR. `STAGE_BATCH_STATEMENTS` (provisional 50) and `STAGE_DEFAULT_CALLS` (provisional 60) are confirmed or changed from that record, kept as dated evidence under `docs/evidence/`.

## Recovery: the reaper (a named writer, not scheduled, not wired)

`reapAbandonedStage(env, {olderThan})` runs one bounded step per call, on owner request, through `scripts/events-staging-maintenance.mjs` (`--status` is read-only; `--reap` needs `--older-than`, `--max-steps`, the repeated database name and a hard request budget; nothing schedules it; the `EVENTS_STAGING_*` credentials come from the operation approval). The order inside a call is fixed:

1. If a CLAIMED set exists (oldest by `touched_at`, partial index `event_stage_claimed_by_age`), continue it: delete up to `REAP_RANGE` (200) children in one batch whose first assertion is that this incarnation is still claimed, then, with no children left, delete the set row.
2. Otherwise select ONE open set whose last durable progress `touched_at` is older than `olderThan` (partial index `event_stage_open_by_age`, `LIMIT 1`, no table scan) and claim it with a commit-time premise (same incarnation, still open, still older than the cutoff).

**Abandonment premise.** Time since the last append is a heuristic, not proof that the writer ended. It is safe to be wrong: a claim is a fenced takeover. From the claim on, every append and the finalization of that incarnation is refused (typed retryable `event_record_contended`), a delayed delete cannot touch a reopened set (incarnation premise) and a new incarnation opens only after the claimed row and its children are gone. A paused live writer loses its work and restarts from the durable state; it never corrupts a fresh incarnation. Choose `olderThan` well above the budget of one producer invocation so a healthy slow attempt is not wasted.


## Measurement harness

`node scripts/events-staging-measure.mjs` is dormant and offline by default: producer-shaped fixtures (the history-import mapper over legacy watchlist objects), a checkpoint-shaped witness, interrupted/resumed, visible replay, reader pages, wide multi-fill mutations and the reaper, all through `scripts/events-d1-http-env.mjs` so statements, bound values and bytes are counted from what is sent and a hard budget is enforced before each request. `--provider` targets an owner-provisioned isolated scratch database only (refuses the production database uuid and name unconditionally; refuses an account equal to the production account unless `--same-account-scratch <name>` repeats the exact scratch name, per the [owner decision of 13 Dec 2026](https://github.com/vladimino/iptv-watchlist/pull/1517#issuecomment-7680000400) that E2 uses a same-account scratch database; requires `--confirm-scratch <name>`, the approved account/uuid/schema pins, the provider's own identity, d1/1, an empty Events namespace and every `--max-*` limit; no redirects, no retries) and additionally reports the provider's own `meta.rows_read` / `rows_written`. It is not run as part of this PR.

**Scratch preflight (implemented, inert).** `--provider` additionally requires `--approved-account <id>`, `--approved-database-id <uuid>` and `--expect-schema <schema_contract version>`: the identity and schema the owner approved, repeated on the command line and compared with the environment, so a name or an environment variable alone is never an identity. Before any measured request the harness makes one fixed, unretried, write-free read of the provider's own record of the database (`GET /accounts/<account>/d1/database/<id>`) and refuses unless the provider answers with `success: true` and reports that exact uuid and name. That read is inside the operation-wide fence: it counts as one request (zero statements, bound values and body bytes, reported as `metadataRequests`, attempted calls included), a budget of one request therefore permits only that read and returns typed `incomplete` before any SQL call, and its timeout is capped to the remaining deadline; it then reads `schema_contract` and refuses unless it holds the expected version, and keeps the content checks (the 0059 chain plus the staged carrier, the Events authority open on `d1` at generation 1 (the supported scratch contract; any other, missing or malformed pair is refused before a setup write), an empty Events namespace). The numeric pins and limits (`--expect-schema`, every `--max-*`) must be explicit positive integers; a bare or malformed flag is a refusal. Scratch provisioning of the 0001-0073 chain plus the staged carrier is verified in the concrete measurement envelope, not by a schema fingerprint. Every refusal happens before a measured request; a hard budget or an uncertain write during the preflight reports `incomplete` (exit 2) with the typed reason, a refusal is exit 1. A committed finalization whose read-back is lost is reported `committedUnconfirmed` and stops the measurement as incomplete.

**Gate before any live measurement.** Delivering the preflight does not run it. The provider run needs the owner-approved scratch database (exact account, uuid, name and schema version) and an operation-specific GO with the bounds of the run; it is the scratch-measurement boundary of the C2 plan and runs before C2. The numbered apply remains a separate owner approval.
