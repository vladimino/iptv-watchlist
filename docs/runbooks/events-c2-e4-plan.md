# Events C2: the exact E4 L3 plan (AIR-720, prepared 16 Dec 2026, not executed)

**Status: prepared offline, nothing executed, nothing authorized, and not yet requestable as a GO.** The Controller's review of #1647 asked for an exact, finite, fail-closed plan. This page gives it from the delivered code (read at main `6d3d18be`), and it names the **engineering gaps that block a GO** in [the gap register](#engineering-gaps-and-proposed-remedies). The owner should not be asked to invent a window or a resource cap: the numbers below are derived from observed timings, and the gaps are closed by reviewed slices first. Procedure and reasons stay in [events-c2-switch.md](events-c2-switch.md) (H-0 to H-5), the [path matrix](events-c2-path-matrix.md) and the [import runbook](events-history-import.md). Values here are contracts, never current facts; the present state is read live at the GO.

**Preconditions already met (dated evidence).** Admission carrier 0082 applied and independently accepted on 16 Dec 2026 ([evidence](../evidence/d1-migration/air-720-0082-apply-2026-12-16.md)); the E3 delta import has a dated PASS; E2 retained `STAGE_BATCH_STATEMENTS` 50 and `STAGE_DEFAULT_CALLS` 60. **The final fenced pass of E4.3 is still mandatory; the E3 pass is not a substitute.** The marker is one way: after E4.5 there is no way back.

## Design principle: what is the fence and what is load reduction

The correctness fence of the window is the admission carrier plus the positive drain (H-2a): every D1 Event write asserts `closed=0` at commit (exact), every legacy R2 journal effect registers an in-flight token or is refused (`withLegacyEventWrite`), and the switch commits only when admission is closed, **zero** registrations are unresolved, the final pass is the newest and the counts match. The per-path controls of H-1 do not carry that guarantee. They reduce churn and let owed Events drain into their durable outboxes before the close, which are then delivered after resume. A path whose control has **no delivered callable** is therefore an owner-attested, non-fencing step, not a correctness hole; the owner decides below whether that is acceptable. A control that exists is used only through its delivered interface in the catalog below.

## Pins, checkout and the two operators

One clean checkout on `main`, named in the GO, with `git status` empty. Only two composites are used in E4 and both come from `--pins` at that checkout: `scripts/events-history-import-production.mjs --pins` (the import operator, E4.3) and `scripts/events-authority-switch-production.mjs --pins` (the switch operator, E4.2, E4.4, E4.5, E4.6; it pins the numbered `migrations/0082_event_write_admission.sql`, SHA-256 `7176d0224defc1ccde9d43b66509c76652cd98528efb5b5f6776469b6596efe1`). **The d1-migration-window operator and any migration are not part of E4**: the schema is already at 82 and no extra GO or migration is implied. At main `6d3d18be` (historical for execution, recompute at the GO checkout): switch `792e81d8daff7cd347c98e2141b5c32af2f85aefeffee85f099a28e0615ae3f2`, import `f045437bf43f5eece2c6544b1b6eb6faa6a08a9b1f4ca8b1d110c2657d6eb088`. If a remedy slice below changes a pinned file, both digests are recomputed at its merge.

## Finite window: budget, admission check and abort reserve

Observed: the E3 `--parity` run took 1,300,045 ms (21.7 min) for 2,253 objects (6,763 sequential requests, about 192 ms each, 577 ms per object, 0 retries); other step timings were not recorded, so they are estimated below with their arithmetic. Parity is read-only, has no cursor and restarts from zero. Per-command bounds today: 30 s per request, zero retries (except the parity read guard), `--max-rows` 250 (cap 1,000), `--page-size` 200 (cap 500), `--max-pages` up to 1,000.

**Clock definition.** `T0` is the commit time of the E4.2 admission close. Writers are held from `T0`; before `T0` only drain and controls run.

| Phase | Nominal | Cap (never launch a command that would exceed it) |
| --- | --- | --- |
| E4.0 reads and E4.1 controls and drains, ending with the E4.2 close at `T0` | 10 min | 20 min before `T0` (the longest drain bound is the 5-minute EPG lease) |
| E4.3 final listing, read, apply, legacy-link | 2 min if nothing is new | 10 min |
| E4.3 parity | 22 min | **40 min** (needs the remedy G1; the delivered limit is 90 min) |
| E4.3 readiness, E4.4 seed, E4.5 switch, tail listing | 3 min | 8 min |
| E4.6 resume and read-only checks | 3 min | 7 min |
| **Window `T0` to resume, total** | about 30 min | **65 min hard cap, plus 15 min reserve for abort or resume = 80 min** |

**Admission check before any write (E4.0).** Do not start E4.1 unless, at the start of E4.0: at least **25 minutes remain before the next `:00` UTC** (the hourly Discovery close writes regardless of its admission and is the one writer a control cannot stop before `T0`; after `T0` it is refused, not accepted) and the next 03:24 UTC Poster firing is either after the E4.2 close is expected (`now + 20 min`) or the window is explicitly scheduled to start after 03:50 UTC. Do not start when a Letterboxd slot Workflow instance is open, when the Producer outcome drain tick is not within the previous hour, or when the pinned Worker version id cannot be read. During the window, **before dispatching each command, compute `elapsed(T0) + cap(command) + 15 min reserve <= 80 min`; if not, do not dispatch it, abort or resume per the matrix below.** An in-flight listing, read, apply, close, seed or switch is never killed to make a deadline; only the read-only parity stops at its own typed deadline.

The window therefore fits one hour only nominally; it is not claimed to fit between two `:00` closes after `T0`, because closed admission refuses the close writes rather than letting them land.

## Exact forms

Every import write needs `--target iptv --confirm <command word> --operator-sha256 <import digest> --go <GO link>`; read-only commands need none. Each flag takes one value and may appear once. Files: `--out-file`/`--carry-file` local, never committed.

| Step | Form | Request bound |
| --- | --- | --- |
| E4.0 | `events-history-import-production.mjs --status`; `events-authority-switch-production.mjs --status` (read-only, D1 credentials); the live reads of the preflight list below | 1 + 1 invocations; the live reads are listed with their maximum calls |
| E4.2 | `events-authority-switch-production.mjs --admission-close --reason <text> --expect-changed-at <changed_at, ISO with ms and Z, from E4.0> --expect-reason <reason or none> --target iptv --confirm admission-close --operator-sha256 <switch digest> --go <link>` | 1 guarded batch; no retry; reconcile with `--status` (matrix below) |
| E4.3 listing | `events-history-import-production.mjs --listing --kind final --target iptv --confirm listing --operator-sha256 <import digest> --go <link> [--max-pages 10]` (refused with `final_pass_requires_drained_admission` unless closed and drained, checked on every invocation) | at most 4 invocations (about 3 pages of 1,000 keys); a partial pass resumes with the same command |
| E4.3 read | `--read ... --confirm read ... --max-rows 250 --page-size 200 [--after <next> --carry-file <previous out-file> --out-file <file>]` until verdict `done` | at most 4 invocations (1 expected with nothing new; 250 rows each, so up to 1,000 new keys) |
| E4.3 apply | `--apply ... --confirm apply ...` with the same continuation, until `done` and `openExceptions = 0` | at most 4 invocations |
| E4.3 link | `--legacy-link --queue-file <fresh local copy of enrichment/removal-rating-lookups.json, taken after the clean pass> --out-file <legacy-link file>` | 1 invocation; the queue copy needs the remedy G3 |
| E4.3 parity | `--parity --out-file <parity file>` (read-only, under the delivered read guard, deadline per G1) | 1 run; a typed stop is re-run at most once and only if the budget check still passes |
| E4.3 readiness | `--readiness --legacy-link-file <legacy-link file> --parity-file <parity file> --out-file <readiness file>` | 1 invocation |
| E4.4 | only if a fresh `--status` after the drain shows `behind: true`: `--seed-seq --seq-target N --target iptv --confirm seed-seq --operator-sha256 <switch digest> --go <link>`, N at or above the fresh `served`, at most 1,000,000 above | 1 batch, plus at most 1 re-run after a stale-target refusal (nothing was written) |
| E4.5 | `--switch --readiness-file <readiness file> --target iptv --confirm switch --operator-sha256 <switch digest> --go <link>`, then the tail listing `--listing --kind verification` (read-only effect on the corpus, one manifest pass) | 1 batch; tail at most 2 invocations |
| E4.6 | `--admission-resume-open --reason <text> --expect-changed-at <changed_at read after E4.5> --expect-reason <reason> --target iptv --confirm admission-resume-open --operator-sha256 <switch digest> --go <link>`; read-only `GET /api/events` checks | 1 batch; the checks are listed in H-5 |
| Controller readback | one `--status` of each operator plus the read-only `GET /api/events` checks | at most 2 invocations and 3 GETs |

Total import-operator invocations (E4.3 and tail): at most 4 + 4 + 4 + 1 + 2 + 1 + 1 = 17; switch-operator invocations: status 2 to 4, close 1, seed 0 to 2, switch 1, resume 1.

## Controls: the delivered callable for each, or the gap

All HTTP below is behind Cloudflare Access (owner login via `cloudflared`; the `cloudflare-access-read` skill authorizes read-only GETs only, so each POST needs its own action-specific owner approval inside the GO). "Callable" means a delivered interface; **Gap** means nothing delivered sets it.

| Path | Callable and exact transition | Readback and max calls | Restore |
| --- | --- | --- | --- |
| 1 EPG | `POST /api/epg/executor` `{"action":"close_admission","target":"external"}`, then `{"action":"complete"}` (`src/epg-orchestration.js:220-241`; the runbook's "`switchMode close`" is shorthand for these two actions). `close_admission` refuses `switch_open` and `already_in_mode`; `complete` refuses `not_switching` and `drain_not_verified` and only completes once the lease is not live, no seal is open and the recorded Workflow instance has ended | `orchestration` in the `epg_status` and `epg_pipeline_status` MCP tools; `run.epgEventPending` and `watchlistEventPending` fields to be confirmed against a live read at E0; 1 call each, `complete` may repeat while the drain is unverified | **no abort action**: a full second transition (`close_admission` target `cloudflare`, then `complete`) under its own approval; **Gap G4 (confirm that `external` is the intended quiescent mode)** |
| 2 and 3 Letterboxd | `GET /api/letterboxd/sync/mode` then `POST /api/letterboxd/sync/mode` with `action` in `close_admission`, `complete`, `abort`, `drain`, `resume`, each with `confirm` equal to the action, `expectEpoch`, `expectRevision` read just before (`src/letterboxd-sync.js:1062-1094`). `drain` then `close_admission` target `external` requires `effects.drained` | the GET fields (`mode`, `drain`, `effects`, `canary`); the open Workflow instance list through the Cloudflare API connector (item b below); 1 call per transition; `pin_mismatch` is never retried | `abort` returns a `switching` row to its mode; every return to `cloudflare` ends in a canary hold, never the full schedule. **Gap: `canary:none` cannot be set by one call**, the runbook shorthand differs from the code |
| 4 Producer | none (the hourly cron drains at most 8 rows per tick; `PRODUCER_DELIVERY_HOLD` is a constant, so a deploy) | `GET /api/monitor/status` `eventPublication.pending.byCarrier`, up to one hour stale; no on-demand drain | none; the window is planned right after a drain tick; attested |
| 5 Prediction | external Task is the admitter (owner attestation); no aux `closed` callable exists | `prediction_queue_overview` (runner lease); aux outbox count not readable; **Gap** | none; attested |
| 6 Taste profile | none | no read of "Event owed"; owner does not PUT; re-PUT of the current version (owner PUT, needs its own approval) drains | none; attested |
| 7 Catalog Enrichment | `POST /api/admin/settings/catalog-enrichment` `{"action":"pause","expectedRevision":<n>,"requestId":"<8-100 chars>"}` with `Origin`, `X-IPTV-Admin-Action: catalog_enrichment_settings` and an owner Access JWT (`src/admin/settings.js:210-250`); whether a `cloudflared` token satisfies the Worker's owner check is **unverified** | `GET /api/admin/settings` (`control`, `draining`) or `catalog-enrichment-universal-production.mjs --status`; 1 pause call, no retry; `503 outcome unknown` is read again, never replayed | `{"action":"resume","expectedRevision":<read after the pause>,"requestId":<fresh>}` as its own approved call. Per-tick delivery was retired by AIR-927, so only owed episode Events remain |
| 8 Poster | none (daily cron `24 3 * * *`; the sweep starts on the first firing of a week) | `catalog_posters` Monitor stream (up to one hour stale) | none; the window avoids 03:24 UTC |
| 9 Discovery | **Gap: no delivered callable sets Discovery admission to `held`** (the `--hold` operators are retired, ADR 0162); `discovery_workflow_rollover` is not a hold | `epg_pipeline_status {view:"operational"}` and `discovery_workflow_rollover {"mode":"dry_run"}` (read-only blockers: `lease_live`, `checkpoint_unsaved`, `instance_active`, `wake_imminent`); outbox and fault-ledger counts are uncounted | none; attested; the hourly `:00` close is handled by the admission check above |
| 10 started | **Gap, blocking as written:** the delivered `started-d1-sql.mjs hold` SQL is guarded on `mode='r2'`, but the window requires `started_authority = d1`; no `d1/open` to `d1/held` statement exists and the generator only prints SQL | `SELECT mode, generation, writes FROM started_authority WHERE id=1` (no wrapper); `GET /api/started` | the same missing transition |
| 11 removals, `POST /api/events/bootstrap`, `POST /api/enrichment/ratings/backfill` | not run; no gate | the closed admission refuses their legacy effects | owner attestation |

**Verification sources (all read-only, no deploy):** (a) deployed Worker version: `GET /accounts/{id}/workers/scripts/iptv/deployments` through the Cloudflare API connector, one version at 100 % traffic, compared before and after as a list (a deploy and rollback between reads shows in the history); (b) Workflow instances: `GET /accounts/{id}/workflows/<name>/instances?status=<status>&per_page=100` for every nonterminal status (`queued, running, waiting, paused, waitingForPause, rollingBack`) for `iptv-epg`, `iptv-letterboxd`, `iptv-discovery`, `iptv-producer`, `iptv-prediction-start` and `iptv-catalog-enrichment`; (c) pinned-version open-invocation logs: `POST /accounts/{id}/workers/observability/telemetry/query` (the `cloudflare-observability-read` path only; logs last at most 7 days) **but no documented version-scoped open-invocation query exists, Gap G5**; (d) outbox counts: `GET /api/monitor/status` `eventPublication` (hourly, partial, five carriers uncounted); (e) ChatGPT Scheduled Tasks are external and unreadable by the repo (attestation); the Worker cron declaration is in `wrangler.jsonc`.

**Owner or operator attestations (not API evidence):** the external Prediction Task and any Scheduled Task are not scheduled or running in the window; nobody calls the bootstrap, ratings backfill or removal routes; no taste-profile PUT; no merge to `main` (no deploy) and no other importer, disposition, exception or cleanup operator in the window; the in-flight HTTP and Workflow-step wall bounds that the repo cannot prove.

## Fail-closed state matrix (no replay, no restore on an unknown)

Every transition is one guarded batch that is never replayed on its own evidence. After each, read the strict snapshot (`--status`); the allowed reconciliation is **at most 3 reads, 30 s apart**, then stop.

| Observed after E4.2 | Meaning | Action |
| --- | --- | --- |
| marker `r2`/0, admission closed at the **attempt's** `changed_at` and reason | closed, matches this attempt | continue |
| marker `r2`/0, admission still at the **expected preceding** revision | known not committed | stop; one re-run of the same command is permitted only under the same GO after a positive read, at most once; otherwise escalate |
| marker `r2`/0, admission closed but `changed_at` or reason differ from the attempt | a newer or unrelated closure | do **not** reopen it, do not equate it with this attempt; stop and escalate |
| marker or admission unreadable, or `unknown` after 3 reads | unknown outcome | **stop; no abort-open, no restore of any control, no replay**; reads only; escalate to the owner and Controller |
| marker `d1`/1 at any point before E4.5 was dispatched | cannot happen under this plan | stop; escalate |

| Observed after E4.5 | Action |
| --- | --- |
| marker `r2`/0 (positively read, switch refused or not applied) | not switched; `--admission-abort-open` bound to the positively established `r2`/0 closure at the recorded revision, then restore the controls whose prior state is recorded and whose transition is authorized; a new `final` pass is required for any later attempt |
| marker `d1`/1 (positively read, including a lost reply read back by the library) | switched and terminal; `--admission-resume-open` only with the revision read after the marker is `d1`; forward fix only |
| unreadable or unknown marker | **stop; no abort, no resume, no replay, no restore**; reads only (at most 3), escalate; the terminal-marker hazard is why an unknown never restores |

Control restoration: a control is restored only when its prior state was recorded at E4.0, its restore transition is named in the catalog and the GO authorizes it, and the current revision is read just before; an unknown revision or mode is left alone. **A broken fence voids the final pass:** any legacy key after the final listing, any admission reopening, a version change or a different admission revision requires a **new** `final` pass, allowed at most once per window and only if the budget check passes; otherwise abort. An unknown outcome is never permission to retry.

## Evidence and acceptance

Per row: the exact command (flags, never secrets), pins and checkout, start and end in UTC and Madrid, every readback, the bookmark where an operator reports one, and the request accounting reported or unknown. Credentials only from the local `D1_BACKFILL_*` and `R2_SNAPSHOT_*` environment. The Controller performs an independent read-only readback. E5 (natural acceptance per writer family, owner product check) goes through the [Verification queue](../process/trello-card-conventions.md#board-state-верификация); no producer is run to clear it.

## Engineering gaps and proposed remedies

None of these is implemented by this page; each needs its own reviewed slice, and a GO is requested only after the blocking ones are delivered.

| Gap | Effect | Proposed remedy | Blocks the GO |
| --- | --- | --- | --- |
| G1 parity deadline | the read guard allows 90 min (`PARITY_POLICY.deadlineMs`, 60 retries, worst case about 55 min), which exceeds the 40-minute cap; the CLI exposes no flag | a `--parity-deadline-ms N` flag (default unchanged, hard-capped at 90 min) passed to the existing guard; a typed stop is `network`/`deadline` with write state none; the existing retry guard stays; changes the pinned import file and digest | **yes** |
| G2 no outer window deadline | only the actor's check between invocations bounds the window | the explicit pre-dispatch rule above, run by the executor and recorded in the receipt; an optional `--deadline-at` checked only between pages and before a write batch is a later slice | no (the rule is the bound) |
| G3 removal-queue copy | no delivered script reads `enrichment/removal-rating-lookups.json`; the E3 one-off helper failed once | a read-only fetch command with a fixed key and aggregates-only output | **yes** |
| G4 EPG control semantics | the runbook shorthand differs from the code, no abort exists | owner and Controller confirm `close_admission` target `external` then `complete` as the intended quiescent state and its restore; or accept EPG as attested | decision |
| G5 version-scoped log evidence | no documented query of pinned-version open invocations (H-2 leg 3) | a tested read-only telemetry query, or the documented bound-based fallback of H-2 with the Workflow lists empty | decision |
| G6 started hold | delivered SQL is `r2`-only; no `d1` hold | either drop the hold, because the exact D1 fence and the legacy registry already cover Started writes, or deliver a guarded `d1/open` to `d1/held` operator | decision |
| G7 Discovery, Producer, Prediction aux, Taste, Poster | no callable control or count | accept as attested non-fencing steps (the carrier is the fence), or deliver controls | decision |

## Owner decisions this plan asks for (after the blocking gaps are delivered)

G4 to G7 dispositions (the recommendation is to accept the non-fencing controls as attested and to drop the started hold); the L3 GO naming the checkout and the two pins; confirmation that no Scheduled Task or deploy occurs in the window. The window start is **not** a free choice: it must satisfy the admission check above, and the clock caps are fixed here. **Not authorized by this page:** any E4 step, provider request, listing, import pass, control change, drain, switch, flag, Task, Access change, deletion, backfill or R2 retirement.
