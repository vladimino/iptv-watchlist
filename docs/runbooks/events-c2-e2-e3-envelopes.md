# Events C2: concrete E2 (scratch measurement) and E3 (delta import) envelopes (AIR-720, prepared, not executed)

These are the two concrete boundary packages of the [C2 envelope](events-c2-envelope.md) that need no quiescence: **E2**, the provider measurement of Event staging on an isolated scratch D1 database (P5), and **E3**, the delta import that resumes the completed online import. **Nothing here is authorized.** Each boundary needs its own exact owner GO naming the clean checkout commit, the pins printed at that checkout and the values below, and stops at the first failed readback. 0074 is applied and accepted ([evidence](../evidence/d1-migration/air-720-0074-apply-2026-12-13.md)); E1.2 (the admission carrier) waits for its own number and is outside both boundaries. Neither boundary depends on 0075. Window times are Europe/Madrid with UTC where it matters.

Actor of both boundaries: the Executor of the responsible Events stream (AIR-720), with that stream's Controller reading back independently. One planned scope per boundary; each phase below carries its own bound.

## E2: provider measurement on an isolated scratch database

**Purpose.** ADR 0240 decision 7 requires the D1 batch bounds of staging to be measured on the provider; `STAGE_BATCH_STATEMENTS` (provisional 50) and `STAGE_DEFAULT_CALLS` (provisional 60) are confirmed unchanged **with evidence**, or changed by a reviewed PR if the evidence says so. The measurement touches **no production database**. It is not a production operation, so the production-target sentence of the C2 envelope does not apply; the Cloudflare account is touched only through the scratch database.

### What the harness actually checks (`scripts/events-staging-measure.mjs`)

`providerTarget` refuses a target whose database uuid or name equals production (unconditionally, whatever else is passed), whose name does not match `/scratch/i`, or whose account id **equals the production account** unless `--same-account-scratch` repeats the exact scratch name (the owner-approved same-account exception, implemented by the reviewed harness change that follows [the owner decision](https://github.com/vladimino/iptv-watchlist/pull/1517#issuecomment-7680000400)); it requires `--confirm-scratch` to repeat the name, `--approved-account` and `--approved-database-id` to repeat the approved identity, `--expect-schema`, and every `--max-*` limit as an explicit positive integer. The preflight then makes one unretried, write-free read of the provider's own record (uuid and name must equal the approved identity) and `requireSchema` checks only: `schema_contract.version` equals `--expect-schema`, the staging schema is installed (`stagingSchemaInstalled`), `event_authority` is `d1` at generation 1, and `event_record` and `event_stage` are empty. It checks presence, version and an empty namespace; it is **not** a full schema fingerprint comparison, so the provisioning readback below carries that.

### Target: no compatible existing candidate in the records

Searched the repository records for an isolated database (evidence of AIR-178, AIR-554, AIR-603, AIR-703, AIR-760 and the AIR-928 proof in the [import runbook](events-history-import.md)):

| Record | State | Compatible with `--provider`? |
| --- | --- | --- |
| `iptv-air703-scratch` (AIR-703, 29 Nov 2026; AIR-928 DDL proof, 12 Dec 2026, namespace `air928_ddlproof_*`) | exists per the last record, in the production Cloudflare account; chain 0001 to 0056 (`schema_contract` 56) and the AIR-928 proof namespace; uuid not recorded in the repository | **Reuse-first candidate, not verified**: the same-account scratch exception makes its account acceptable; it is at schema 56, not 74, not recorded at authority `d1`/1 and not verified empty, so identity and state are read once under the E2 GO before anything is written |
| `air603-atomicity-scratch` (AIR-603) | deleted after the measurement | no |
| `iptv-aux-p3-benchmark-20261123` (AIR-554) | deleted | no |
| AIR-178 scratch | historical v2 schema, not recorded as retained | no |

Every recorded scratch database lived in the one Cloudflare account the connector sees (the production account), each under a per-resource owner permission. **No database in the available records is known to satisfy the harness as it stands**; the only candidate is the one above, whose present identity and state are unknown. Nothing was contacted to establish this (no listing, no read).

### Owner decision (13 Dec 2026): same-account scratch, reuse first

The Product Owner chose **option B** ([decision](https://github.com/vladimino/iptv-watchlist/pull/1517#issuecomment-7680000400)): the one recorded Cloudflare account hosts the scratch database through a narrowly scoped exception; no second account. The harness keeps the cross-account default and accepts the production account only with `--same-account-scratch <exact scratch name>` together with the repeated approved account, database uuid and schema pins; the production database uuid and name are refused unconditionally; the provider's own record, schema, d1/1, empty Events namespace, finite limits, no redirects and no retries are required as before. Because a Cloudflare D1 token cannot be restricted to one database, the guard is application-level, bounded by the preflight, the budgets and revocation after the run. The decision authorizes engineering and delivery only: no provider contact, provisioning, measurement or other live operation, and E2 does not gate E3.

**Reuse first.** `iptv-air703-scratch`, if it still exists, is reused only after its identity and state are read once under the E2 GO and it is brought to the exact state below and verified empty; its current identity and state are **not** assumed. Otherwise one fresh scratch database is created. A leftover `air928_ddlproof_*` namespace does not affect the empty-Events check.

### Provisioning and verification path (separate bound from the measurement)

Under the GO, by the named actor, one phase, finite and unretried:

**Target identification precedes every write.** The exact provisioning and measurement authorization identifies the target before any write: if the reused candidate's uuid is not yet known, the first step is the single scoped provider read of step 1 and the operation **stops at that holdpoint** for the owner to confirm the identity read back; if it does not exist or is not compatible, one fresh scratch database is created under the same authorization. This adds no new infrastructure requirement.

1. Read the provider record of the chosen database once (name, uuid, account): equals the identity the GO names.
2. Bring it to **version 74 by the real chain at the GO checkout**: the repository migrations `0001` to `0074` in order (for a reused database at 56, the remaining files `0057` to `0074`), applied the way the AIR-703 scratch pass applied them, through the D1 REST `query` endpoint one file at a time, each followed by its `schema_contract` readback. The pins are the checkout commit and the SHA-256 of each applied migration file, named in the GO.
3. Move the Events authority to `d1`, generation 1, with the same SQL the offline rehearsal uses (`SWITCH_SQL` of `tests/event-authority-lib.mjs`, the one-way `r2` to `d1` transition on this scratch database only).
4. Read back: `schema_contract.version` 74; the 9 staging objects and the five guards (`eventRecordSchemaVerdict` `active`, `stagingSchemaInstalled` true); `event_authority` `d1`/1; `event_record` and `event_stage` empty. Compare the normalized definition fingerprints with the delivered v73 reference plus step 74 where the operator's reference allows it, because the harness preflight does not.

A provisioning step with an unknown outcome is read back, never re-sent; the owner's reset is deleting and re-creating the scratch database.

### Measurement (own bound)

Explicit sizes and budgets, the same on the offline rehearsal and the provider run. The offline rehearsal (E2.0) is the same command **without** `--provider` and without any identity flag; the provider run is:

```bash
node scripts/events-staging-measure.mjs --provider \
  --confirm-scratch <scratch-database-name> --same-account-scratch <scratch-database-name> \
  --approved-account <scratch-account-id> --approved-database-id <scratch-database-uuid> --expect-schema 74 \
  --refs 1001,5000,20000 --fills 1,50,200,450 \
  --max-requests 3000 --max-statements 45000 --max-bound-values 3700000 --max-request-bytes 75000000 --max-seconds 2700
```

`--same-account-scratch` is required because the approved account is the production account (the owner decision above) and must repeat the exact scratch name; the production database uuid and name are refused whatever is passed. Credentials `EVENTS_STAGING_SCRATCH_ACCOUNT_ID`, `_API_TOKEN`, `_DATABASE_ID` and `_DATABASE_NAME` come from the operation approval, never printed, and the token is revoked after the run.

**Basis of the limits (offline rehearsal, 13 Dec 2026, checkout `b1b3ff55` of this branch on merged `main`, not a provider measurement).** `node scripts/events-staging-measure.mjs --refs 1001,5000,20000 --fills 1,50,200,450` completed 28 of 28 cases. The harness counts everything it sends, setup writes included: **1,457 requests, 21,400 statements, 1,835,316 bound values and 36,443,331 request bytes**; observed maxima per request or statement are 56 statements in a request, 98 bound values in a statement and 96,839 request bytes (`accounting` `offline-sqlite`: no index writes, no provider meta). The proposed provider budget is about twice those totals, with metadata and readback overhead included; the seconds limit allows 2,700 s because each request pays provider latency the offline run does not. A budget refusal is a typed `incomplete`, not unsafe. The same command with exactly the proposed finite budgets ran offline on 13 Dec 2026 and completed 28 of 28 cases with the budget unexhausted; it is run again at the GO checkout first. (An earlier figure of this page summed only the reported cases and omitted setup; the totals above replace it, and a rehearsal with the earlier proposed limits ended `incomplete`, which is how the gap was found.)

**What is reported.** The provider run records, per case, the harness's observed `maxStatementsInRequest`, `maxBoundValuesInStatement`, `maxRequestBytes`, the provider's own `meta.rows_read` and `meta.rows_written` (index writes included) and the largest **accepted** batch. These are measured accepted bounds, not a discovered provider ceiling: the harness does not probe SQL statement size to failure, and the evidence must not state an inferred provider maximum.

**Prediction details.** Details are not staged: staging carries references and sources only, and an Event whose details do not fit is refused whole (`fit` is the exact 100,000-byte parent-statement fit, opt-in for Prediction details, covered offline by `tests/prediction-event-visibility-d1.mjs`). E2 therefore does not include a Prediction details case. The remaining gap is provider acceptance of a parent statement near 100,000 bytes, named as P6 live evidence, not an E2 deliverable.

| Step | Operation | Readback and holdpoint | Stop |
| --- | --- | --- | --- |
| E2.0 | the offline command above on a clean checkout at the GO commit | exit 0, 28 of 28 cases complete, budget not exhausted; record date, commit and accounting | any failure |
| E2.1 | provisioning phase (above) | the four-point readback to version 74, `d1`/1, empty records and stages | any mismatch, partial presence or unknown outcome |
| E2.2 | the `--provider` command | the preflight accepts the approved identity, version, authority and empty namespace; each case `complete` | a refusal (nothing measured); a budget refusal or an uncertain write is `incomplete` and stops the sequence, never retried |
| E2.3 | record | dated aggregate evidence (checkout, limits, per-case accounting, measured accepted bounds, the GO link; never tokens) and the Controller's acceptance; `STAGE_BATCH_STATEMENTS` 50 and `STAGE_DEFAULT_CALLS` 60 confirmed unchanged by that evidence, or a reviewed PR before any live staged publication | evidence not accepted: C2 does not start |
| E2.4 | cleanup and revocation (own bound, optional) | the scratch token revoked; deleting or keeping the scratch database is an explicit owner decision, **never automatic** | token still live |

### Failed-dispatch diagnostics (AIR-720, after the failed E2.2 of 14 Dec 2026)

The shared Store normalizes an unrecognized provider error to `event_record_unavailable`, so the HTTP boundary (`createHttpD1Env`) keeps its own record and the harness reports it in the `harness failure` and `uncertainWrite` entries. Each record holds only numbers and tokens from fixed allow-lists, never a message, body, SQL, bound value, id, URL or credential: `ordinal`, `kind` (`sql` or `metadata`), the phase (`case` with its fixed label, or `setup` with a step token), `access` (`read` or `write`), the attempted shape (statements, bound values, request bytes), `httpStatus`, numeric `providerCode`, `category` (`rate_limited`, `server_error`, `credential_refused`, `transport`, `timeout`, `malformed_envelope`, `partial_envelope`, a classified `sql_*` token or `statement_failed:<sql_*>`), `transport` class, and `outcome` certainty (`read_no_effect`, `rejected` by the provider, `unknown`). Provider accounting of a failed dispatch is **unknown**, never zero (`unknownAccountingAttempts`).

`stats.max*` are **attempted** maxima (raised before sending); `acknowledgedMaxima` come only from responses that proved every statement. Only acknowledged maxima may be reported as measured accepted bounds. The strict STOP on budget exhaustion and uncertain writes, the retry policy (none) and the defaults 50 and 60 are unchanged; the Worker runtime classification is untouched.

Proposed envelope for the next GO (a proposal, not a GO; no live action under an exhausted GO): the retained scratch is not cleaned by direct deletes of `event_record` or `event_stage` (the immutability guards forbid it). After an owner disposition, provision a **fresh** scratch through the same E2.1 path (full 0001 to 0074 chain pins, `d1`/1, readback to v74), keep the old scratch until its disposition, then one E2.2 with the same limits. A read-only readback of the old scratch (aggregate counts, no payloads) needs its own bound.

## E3: delta import (resume, not a second baseline)

**Purpose.** The online import completed (AIR-795: pass 3, 2,181 manifest objects accounted, parity `ok`; [evidence](../evidence/events/air-795-events-online-import-2026-12-09.md)) and AIR-928 has since retired 44 records, keys and manifest rows ([evidence](../evidence/events/air-928-linked-cleanup-execution-2026-12-12.md)). E3 brings the D1 archive back to parity with the live `events/items/` prefix ahead of the C2 window. Legacy writers keep running; the authority stays `r2`/0; archive rows stay hidden; there is no quiescence, no final pass and no switch.

**Last accepted counts (dated 12 Dec 2026, not live pins).** After the AIR-928 cleanup: `event_record` / legacy keys 2,134 / 2,134, `event_import_manifest` 2,137 rows, 2,233 R2 objects (the feed also showed 2,233 events), no `catalog_enrichment` event. `--status` at E3.1 reads the fresh counts. **Only R2 growth is expected**: while no importer runs, the D1 figures (2,134 records, 2,137 manifest rows) are not expected to move, so any D1 movement is reconciled against actual authorized import evidence or the run **stops**. The passes below account for every new or changed key by its settled disposition (imported, alias or evidence) including lawful revisions and relists; there is no one-to-one assumption between new keys and inserted rows.

**Production target and scope.** Every command targets production D1 `iptv` (UUID `3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb`, identity re-verified by the operator) and reads R2 `events/items/` only, plus the one removal-queue document for `--legacy-link`. The operator is `scripts/events-history-import-production.mjs`. The GO pins the **actual clean checkout commit** and the composite digest `--pins` prints there (the table in the [import runbook](events-history-import.md) is intermediate). Credentials come only from the local `D1_BACKFILL_*` and `R2_SNAPSHOT_*` environment, never printed. **One importer only** runs for the whole boundary; no other importer, disposition, exception or cleanup operator runs beside it.

The general form is `node scripts/events-history-import-production.mjs <command> --target iptv --confirm <command> --operator-sha256 <composite> --go <recorded owner GO link> [flags]`. Read-only commands (`--pins`, `--status`, `--decisions`, `--parity`, `--legacy-link`, `--readiness`) need no confirm.

### Operation-level limits (in addition to the driver's per-call caps)

The driver caps one call (`--max-rows` default 250, hard cap 1,000; `--page-size` default 200, cap 500; zero retries, except `--parity`, which runs under the bounded read guard described in the [import runbook](events-history-import.md); 30 s per request). The plan adds finite outer limits, enforced by the actor, who never kills an in-flight write to manufacture a deadline:

| Limit | Value |
| --- | --- |
| Duration of the operation | 120 minutes from E3.1, checked **between** invocations; an invocation already running is left to finish |
| `--listing` | `--max-pages 25` per invocation (about 5,000 keys at 200 per page, over twice the dated 2,233 objects); resumed, at most 4 invocations per pass |
| `--read` and `--apply` | `--max-rows 250 --page-size 200`; at most 12 invocations of each per cycle |
| Closing-pass cycles | at most 3 (listing, then both sweeps, then the next listing); if the third still reports a non-zero count, stop and report: legacy writers are still running, so there is no endless catch-up. The window-time zero is E4.3's job |
| Global cap | at most **8 verification listings and 40 sweep invocations in total** across E3.2, E3.3 (including every `relist` it reaches) and the closing cycles, one `--parity` and one `--readiness`; reaching it stops the run with a report. The 120 minutes is a soft admission deadline checked between invocations, not a hard runtime cap: parity is a full-corpus pass and one invocation can overrun it. An unresolved or unknown outcome keeps its private receipts (out-files, `--status` output) for reconciliation |

### Steps and exact forms

| Step | Operation | Readback and holdpoint | Stop |
| --- | --- | --- | --- |
| E3.0 | `--pins` on a clean checkout at the GO commit | composite and pinned files equal the pins of the exact approved boundary named in the GO (not the historical table); `git status` clean | any difference |
| E3.1 | `--status` | exact target identity; schema at least 74 with the import schema present; authority proven `explicit_r2` at generation 0; manifest counts reconciled with the dated counts above and normal growth; open exceptions by code recorded | mismatch, or authority not r2/0 |
| E3.2 | `--listing --kind verification --max-pages 25`, resumed (same command, interrupted passes continue at the committed cursor) to a **complete** pass | the pass summary lists `new`, `changed` and `absent` against the retained manifest; objects written behind the cursor are expected | `absent` without an owner decision (absent keys are never dropped); a retired per-tick key reappearing is a stop, never a reimport |
| E3.3 | first call `--read --max-rows 250 --page-size 200 --out-file <priv>/read-1.json`; resume `--read --max-rows 250 --page-size 200 --after <next> --carry-file <priv>/read-1.json --out-file <priv>/read-2.json`, then the same shape with `--apply` | verdicts: `continue` resumes with `--after` and the previous out-file as `--carry-file`; `relist` runs a verification listing and sweeps again; `done` proceeds. **After every cycle, including `done`**, the actor reads `--status`: `stop_absent` and `openExceptions > 0` stop the run (non-conflict exceptions can return `done`) | `stop`; `stop_absent`; `openExceptions > 0`; the same keys unresolved after two relists; `owner_decision` (read `--decisions`; the owner names the exact key and etag; no new disposition is recorded here) |
| E3.4 | closing verification pass: `--listing --kind verification --max-pages 25` after the last delta was applied, then both sweeps | one complete pass with `new = changed = absent = 0` and both sweeps `done` with `openExceptions = 0`; the first listing of a delta is **not** this pass | non-zero: process it (relists and lawful revisions are accounted by disposition) and start the next closing cycle (at most 3, inside the global cap) |
| E3.5 | one **fresh** read of the queue and `--legacy-link --queue-file <priv>/removal-queue.json --out-file <priv>/legacy-link.json` (the queue file is that read-only copy of `enrichment/removal-rating-lookups.json`, taken **after the final clean closing cycle**: an earlier cycle can import more removed-film Events and invalidate an earlier result, and `--readiness` trusts the supplied result without recomputing it) | `settled` true; a `match` lists an owed attach for an owner decision, not attached here | any `match` |
| E3.6 | `--parity --out-file <priv>/parity.json` | **full retained-corpus verification**, not a delta-only read: it re-reads every manifest object, so it is budgeted as a whole-corpus pass; `ok` with every manifest object accounted, and its pass equal to the **latest complete verification pass** of E3.4 | any mismatch: stop for a report, nothing is repaired |
| E3.7 | `--readiness --legacy-link-file <priv>/legacy-link.json --parity-file <priv>/parity.json --out-file <priv>/readiness.json` | `ready: true` from the legacy-link and parity results of the final clean cycle (`ready: true` alone is not proof of fresh parity: it requires that parity pass, as checked at E3.6); `accepted: false` is expected (it needs the E4.3 final pass) | `ready: false` |
| E3.8 | record | dated aggregate evidence (pass summaries, verdicts, counts, the GO link; never keys, etags or bodies) and the Controller's acceptance | evidence not accepted |

All out-files live in one private directory outside the repository, are never committed and are removed after the evidence is recorded.

**`--measure` is not part of E3.** It lists and conditionally reads the **entire** archive (`measureCorpus` takes no selector), so it is not a scoped delta read and does not run on ordinary new Events or count growth. A whole-corpus measurement happens only if a concrete reason appears (an unsupported object class) and is then named, bounded and approved separately; the evidence of the bounded delta sweeps (the same conditional reads and mapper) is what E3 uses.

**What a large or unsupported object means.** The archive write path validates with `staged: !archive, wide: !!archive`: **0074 does not enable staged writes for archive Events.** An archive object keeps the inline limits on references (1,000) and sources (100), its details keep the 2,000,000-byte column bound and travel as a bound parameter, and 90,000 bytes is the live inline details limit, not the archive cap. A genuinely unsupported archive object is an **exception for the owner** (visible in `--status` and `--decisions`), never an assumed successful stage and never a silent evidence-only discard.

**Stop conditions, abort and recovery.** Pins, target, schema or authority mismatch; verdict `stop`; absent keys, an open exception or conflict without an exact-etag decision; a `--legacy-link` match; a parity mismatch; or `writeState: unknown`, which is reconciled with `--status` and never blind-retried. The import is invisible and additive before any switch: committed listing pages and dispositions persist, the driver deletes nothing, no retired key is reimported, and a stopped run resumes from the manifest facts.

### E3.6/E3.7 continuation under the bounded parity guard (proposed read-only envelope, not a GO)

**Purpose.** E3.6 (`--parity`) and E3.7 (`--readiness`) first stopped: two read-only attempts ended `network` with no result and both operation-specific grants of the original E3 were exhausted; the dated outcome of this envelope's own runs is in the [evidence](../evidence/events/air-720-e3-delta-import-2026-12-13.md). The cause was not established; the transport had no diagnostics. `--parity` now runs under the bounded read guard ([import runbook](events-history-import.md)): one retry owner, at most 4 dispatches per logical request, a total budget of 60 retries, a 30 s bound per attempt and a 90-minute deadline, a fail-closed read-only proof of every request, and sanitized diagnostics on success and on every STOP. This section is the proposed envelope for ONE separate continuation. It grants nothing: it needs its own owner GO that names the checkout and composite below (or recomputed ones) and this exact sequence.

**Pins (computed offline, no provider call; recompute at the checkout the GO names).** Checkout `6e635feb16fc783ac631d557e1592bc77ede6d09` (merged `main` after #1529). `node scripts/events-history-import-production.mjs --pins` there prints the composite `2f5f826a4a980b952a312153b96f4098b6bba4cd4872bf59548a41bc02ebf5ff` and the per-file digests. A later `main` that leaves the pinned files byte-identical keeps the composite (no re-pin for unrelated changes); a change to a pinned file, or a subsequent authorized migration that is actually applied, re-pins and re-reviews. The clean tree runs from a dedicated worktree; no other executor shares it.

**Baseline gate (exact, read live under the GO, never quoted from this page).** The baseline is the accepted close of the original E3 on schema v75: `0075` is applied and independently accepted ([evidence](../evidence/d1-migration/air-924-0075-apply-2026-12-14.md)); this envelope depends on that recorded state, not on migration 0075 itself, and an exact schema other than the one the GO records is a STOP. Required, all at once:

| Fact | Required value | Read by |
| --- | --- | --- |
| Target | production D1 `iptv`, the pinned UUID | `--status` describe |
| Schema and authority | schema v75, import schema present, authority `explicit_r2` at generation 0 | `--status`, aggregate |
| Pass | pass 5 is both the latest complete and the latest attempted pass, kind `verification`, complete, `listed` 2,253 and `unchanged` 2,253, `new` / `changed` / `absent` 0, no cursor | `--status` pass summaries |
| Manifest | 2,253 rows: `imported` 2,250 and `evidence` 3; no `alias`, `held`, `listed` or `changed` row; no open pass, no open exception | `--status`, aggregate |
| Tables | `event_record` 2,250, `event_legacy_key` 2,250, `event_import_manifest` 2,253, `event_stage` 0 | aggregate |
| Writers | no parallel importer, disposition or cleanup operator | actor attestation in the GO |

**The aggregate read.** `--status` returns manifest counts by state, pass summaries, authority, schema and open exceptions, but not the `event_record`, `event_legacy_key` and `event_stage` counts. Those come from ONE bounded, SELECT-only aggregate on the pinned production target, sent as a single `{sql}` request through the same read-only D1 transport (the `D1_BACKFILL_*` credentials, never printed): `SELECT (SELECT version FROM schema_contract WHERE id=1) AS schema_version, (SELECT mode FROM event_authority WHERE id=1) AS mode, (SELECT generation FROM event_authority WHERE id=1) AS generation, (SELECT COUNT(*) FROM event_record) AS event_record, (SELECT COUNT(*) FROM event_record WHERE origin='archive') AS archive, (SELECT COUNT(*) FROM event_legacy_key) AS legacy_key, (SELECT COUNT(*) FROM event_import_manifest) AS manifest, (SELECT COUNT(*) FROM event_stage) AS stage, (SELECT COUNT(*) FROM event_import_exception WHERE state='open') AS open_exceptions, (SELECT COUNT(*) FROM event_import_manifest WHERE state IN ('listed','changed','held','alias')) AS unsettled, (SELECT COUNT(*) FROM event_import_pass WHERE state<>'complete') AS non_complete_passes`. The provider answer must state `rows_written` 0; anything else is an accounting stop. An aggregate read is not a `--status`: they are counted separately.

| Step | Operation | Acceptance (actual output fields of the delivered code) | Stop |
| --- | --- | --- | --- |
| P0 | `--pins` on the clean checkout | composite and files equal the pins the GO names; `git status` clean | any difference |
| P1 | `--status`, then the aggregate read (before) | the baseline gate above | any mismatch |
| P2 | ONE fresh read-only copy of `enrichment/removal-rating-lookups.json` (taken after P1, inside this run), then `--legacy-link --queue-file <priv>/removal-queue.json --out-file <priv>/legacy-link.json` | `settled` true; candidates, `noMatch` and `match` as in the accepted baseline, `match` 0 | any `match` or unsettled result |
| P3 | exactly one `--parity --out-file <priv>/parity.json` | `ok === true`, `pass === 5`, `checked === 2253`, `mismatchCount === 0`, `order.feed === 2250`, `order.matches === true`, diagnostics `objectsFullyRead === 2253` and no terminal stop; the retries used are reported | any mismatch, any STOP, a diagnostics stop |
| P4 | only after a clean P3: exactly one `--readiness --legacy-link-file <priv>/legacy-link.json --parity-file <priv>/parity.json --out-file <priv>/readiness.json` (the explicit private files of THIS invocation) | `ready === true`, `accepted === false`, `latestCompletePass === 5`, `passKind === 'verification'`, every `blockers` field zero or false, and every `acceptance` flag false EXCEPT `finalPassMissing` (`ready` alone is not proof: `accepted: false` can mask `parityCountsMoved`, `parityStale`, `parityFailed` or `newerAttempt`) | `ready: false`, any other acceptance flag true |
| P5 | after P4, or after a STOP of P2, P3 or P4 when it is safe: `--status`, then the aggregate read (after) | the figures of P1 unchanged and `rows_written` 0 | any difference, or a readback that cannot establish the actual state: report it unresolved and stop |
| P6 | record | dated aggregate evidence (printed summary and diagnostics counters, the GO link; never keys, etags or bodies) and the Controller's acceptance | evidence not accepted |

R2-only arrivals after pass 5 are outside the retained manifest proof by design: no relist and no import is run to manufacture parity.

**Limits.** At most 2 `--pins`, 3 `--status`, 2 aggregate reads, 1 queue-document read, 1 `--legacy-link`, 1 `--parity` and 1 `--readiness` invocation in total, and nothing else. The 120-minute outer bound of the original E3 is inherited and checked between commands; the guard's own 90-minute parity deadline and its per-request bounds apply inside `--parity` and are not raised. The actor never kills an in-flight request to manufacture a deadline.

**Terminal branch.** Any STOP (a `network` after the guard's bounds, `deadline`, `retry_budget`, `request_attempts`, a mismatch, `read_accounting`, `unexpected_write` or any `writeState: unknown`) ends the run: the failed operation is never retried, a failed or unclean parity is never followed by readiness, and a further attempt needs a new GO. The only commands that follow a STOP are the single already budgeted P5 readback (`--status` plus the aggregate read), which is read-only and is also the reconciliation for an unknown accounting; if it cannot establish the actual state, the outcome is reported unresolved. The private receipts (out-files, `--status` and aggregate output) are kept on any STOP or unknown outcome and until the Controller accepts the evidence, then removed; they live in one private directory outside the repository and are never committed.

**Boundary with C2.** E3 does not replace the E4.3 final fenced pass, which runs after admission is closed and the legacy writers are drained and must also come back `new = changed = absent = 0`; entries created after E3 are expected and are the reason it exists. No other importer, disposition, exception or cleanup operator runs between E4.3 and E4.5.

## What the owner decides

(1) The reuse-or-fresh choice of the scratch database, as stated in E2 (the account question is decided); (2) the exact operation approvals, E2 and E3 (the original E3 grants are exhausted; the continuation above is a separate operation that needs its own GO naming its checkout, pins and sequence), each naming the clean checkout commit, the pins printed there and the limits above (the owner may lower the proposed budgets; a lower budget ends a run `incomplete` rather than unsafe). The same-account harness change is ordinary engineering delivered by its own reviewed PR. This page grants no schema apply, provider request, provisioning, listing, import pass, drain, switch, flag, Task, Access change, deletion or backfill, and adds no dependency on 0075 or any new number.
