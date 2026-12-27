# Shared upstream cooldown: `enforce` for every adopting caller (UC3)

> **Stale since 27 December 2026:** the poster routes as an adopting caller mentioned below no longer exist ([ADR 0244 amendment](../adr/0244-universal-film-enrichment-lifecycle-and-receipt-measured-provenance-accounting.md#amendment-2026-12-27-the-old-poster-writer-is-retired)). Skip those items; the rest of this page is unchanged.

[AIR-610](https://trello.com/c/zM8ZlmaV) · card UC3 of [ADR 0207](../adr/0207-letterboxd-admissions-coordinated-in-d1-only.md) decision 7 · [ADR 0211](../adr/0211-catalog-enrichment-producer.md) decision 5 · contract: [shared upstream cooldown](../reference/integrations/upstream-cooldown.md) · predecessor: [observe runbook](upstream-cooldown-observe.md) (AIR-609).

**Delivering this page and its operator change authorizes nothing.** Moving `upstream_coordination.mode` from `observe` to `enforce` is an owner production operation (L2/L3) that needs its **own, separate GO** on AIR-610. The GO names the operator digest and the revision `--status` printed. This page is the activation plan that GO approves; it is not the GO.

The switch is **one mode for every adopting caller** (Discovery, poster routes, Letterboxd Sync, metadata sync, EPG localization, identity checks, removal lookups, and the Catalog Enrichment producer). The activation of 29 Nov 2026 is the dated evidence [AIR-610](../evidence/catalog-enrichment/air-610-enforce-2026-11-29.md); this page stays the procedure. It is not split per producer. No Scheduled Task, flag, Access rule, R2 object, migration or manual upstream request is part of this rollout. Other producers' own failure budgets are unchanged: a cooldown skip still consumes no attempt, failure or quarantine charge.

## What `enforce` does

While a scope's cooldown is active, every adopting caller of that scope, including Catalog Enrichment, takes its existing not-now path and **does not send the request**. For Catalog Enrichment the tick records that as `bySource.<source>.cooldownSkips`. `requests` on the same entry counts only fetches that were sent. `transport` counts every transport outcome, so a cooldown skip is inside `transport` and is also its own counter; `transport` is not a request count. A 429, a Cloudflare challenge or a 403 still extends that scope's cooldown (monotonic: a later write never shortens `until_at`). An expired row is inert and the caller resumes on its next natural decision. A cooldown of one scope never suppresses another. The mode is read once per coordinator, so the change takes effect on the **next run** of each caller. A run that already cached `observe` keeps sending requests until it ends, including after the mode has become `enforce`.

## What the reviewed UC2 evidence does and does not cover

AIR-609 was closed on the offline contract and the [dated observe report](../evidence/catalog-enrichment/air-609-observe-2026-11-29.md). That report is the evidence this plan starts from. It is not repeated here and no caller is started to fill it.

Recorded limits, accepted with that close:

- A natural Wikidata signal was observed. No natural block signal for `tmdb` or `letterboxd` was in the sources read.
- Caller coverage and the resource baseline are partial.
- `would_skip` counts decisions at guards, not the number of requests `enforce` would have prevented. In the removal phase, `enforce` stops at the first pre-claim check, so later per-request decisions do not occur.

Under `enforce` the first real 429, challenge or 403 of `tmdb` or `letterboxd` will skip every caller of that scope even though observe never showed that signal. That is the accepted single-mode behaviour, not a reason to roll out one producer at a time.

## Tools

The operator is `scripts/upstream-cooldown-mode-production.mjs`. Reads, the strict D1 adapter, the digest pin, the single guarded statement, the control-row readback and `cooldownObservations` are the same mechanism as the [observe runbook](upstream-cooldown-observe.md).

| Command | Effect |
| --- | --- |
| `--status --target iptv` | Read-only. Prints the digest, schema version, effective mode, `expectRevision`, the decision of `observe`, `enforce` and `off`, and each cooldown row (reason, `setBy`, expiry, active). |
| `--set --target iptv --mode enforce --expect-revision <n> --confirm set --operator-sha256 <64 hex>` | One statement: `observe -> enforce` at that revision. |
| `--set … --mode off …` | One statement: `enforce -> off` (or `observe -> off`) at that revision. The rollback. |

Refusals before any write include `mode_unexpected` for `off -> enforce` and for `enforce -> observe`, `already_set`, `revision_moved`, `operator_digest_mismatch`, `schema_unexpected` (below version 47), `tables_missing`, `scope_unexpected` and `unknown_state`. A write is never retried. A lost response or a readback that disagrees on mode, revision, `updated_at`, row count or schema version is `write_uncertain` with `retry: false`: run `--status` and decide with the owner. Cooldown rows that natural callers write during the statement are `cooldownObservations` and do not decide the mode write.

## Preconditions (checked live, not from this page)

1. AIR-610 carries a **separate GO** for `observe -> enforce` that names the operator digest and the revision. The AIR-609 close, the migration window and any other card's GO do not cover it.
2. `--status` shows effective mode `observe`, decision `enforce` = `apply`, schema version at least 47, both tables present, and `expectRevision` equal to the revision the GO named.
3. The same `--status` lists the cooldown rows. An active row is the starting state of the report, not a blocker: those callers will skip on their next run.
4. The Worker deployed from the exact `main` commit named in the GO already contains the adopting callers. A deploy applies nothing and changes no mode.
5. Do **not** trigger a run, a Scheduled Task, a sync or an upstream request to produce a skip or an expiry. Wait for the natural ones.

## Procedure (one owner-approved operation)

1. `--status`. Record the digest, `expectRevision`, the three decisions and the cooldown rows.
2. `--set --mode enforce --expect-revision <n> --confirm set --operator-sha256 <digest>`.
3. Independent `--status`: mode `enforce`, revision +1. Cooldown rows may differ from step 1 only by natural writes (`cooldownObservations`).
4. Note the time (Madrid, UTC in parentheses). It starts the acceptance window.

## Holdpoints

Stop and return to the owner, with no second `--set`, when any of these is true:

- `--status` before the write does not show mode `observe` and decision `enforce` = `apply` at the named revision.
- The operator digest is not the digest the GO named.
- The write ends `write_uncertain` or `statement_failed`.
- The readback mode is not `enforce` or the revision is not exactly one above the predecessor.
- A caller skips a scope that has no active cooldown, or a cooldown of one scope suppresses another.
- A skip charges an attempt, a failure or a quarantine budget.

## Rollback

`--set --mode off --expect-revision <n> --confirm set --operator-sha256 <digest>` under the approved operation. The next run of every caller behaves as today. Runs that cached `enforce` or `observe` finish in the mode they cached. Cooldown rows stay until they expire; with `off` nothing reads them. There is no `enforce -> observe` transition. Restoring a Time Travel bookmark is not the rollback and needs a separate GO.

## How to read the evidence

`scripts/upstream-cooldown-evidence-report.mjs` is the UC2 aggregator. It flags `actual_skips` for any `skipped` log line and does not know the mode that coordinator had cached. Do not treat that flag as an enforce defect, and do not infer a cached `observe` or `enforce` from the wall clock. Judge UC3 from the control row, the cooldown expiry, and the callers' own outcomes (Catalog Enrichment `bySource.requests` / `cooldownSkips` / `transport`, and the other callers' run records). A log export with no `upstream_cooldown` events is not proof that no request was sent and not proof that no false block happened. Say which runs were not in the logs.

## Acceptance

Exact readback of `enforce` at revision +1. Then natural evidence, through the same authorized read-only sources as UC2 (Worker logs, `--status`, cron and Workflow history), of:

- a safe skip: a caller did not send while its own scope was cooling, and the skip took the existing not-now path;
- expiry and resume: after `until_at` the same caller sends again on its next natural decision;
- no false cross-scope suppression;
- monitor and log events consistent with those skips (`skipped` in `enforce` is expected; `skipped` while a coordinator still reads `observe` is a defect).

If no natural skip or expiry occurs, the card stays in `Верификация`. Do not force a request to clear it. A dated evidence note is a later PR after the operation, not part of delivering this plan.
