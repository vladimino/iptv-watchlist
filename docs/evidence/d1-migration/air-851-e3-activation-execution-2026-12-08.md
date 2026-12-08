# AIR-851 (E3): activation flip executed — `AVAILABILITY_SOURCE_REFS=on`, settings-only proof; natural acceptance pending

**Date:** 2026-12-08 (flip window 11:38–11:43 UTC). **Card:** [AIR-851](https://trello.com/c/qQWKb04u). **Plan:** [E3 activation runbook](../runbooks/availability-source-refs-activation.md) (delivered by [#1363](https://github.com/vladimino/iptv-watchlist/pull/1363), merge `29b0f10f`, post-merge CI/CD 4/4 SUCCESS run `48049868486`). **Owner GO:** conditional GO on the exact runbook §5, recorded on the card 08.12 12:26 Madrid after the independent plan PASS; execution handoff 12:33 Madrid after verified post-merge delivery (“повторный GO не нужен”). This file records the single approved operation and its immediate readbacks. Natural-generation acceptance is **not** claimed here: the card moved to `Верификация` after the flip, pending the natural publication and Discovery pass (criteria in §4).

## 1. Fresh preconditions (P1–P5, read live immediately before the flip)

- **P1 serving code:** `0934560b`(10:44Z) → `73bc2429`(11:24Z, #1359) → `a27e1425` 100% from 2026-12-08T11:33:04Z (deploy message “PR #1363”, merge `29b0f10f`). Ancestry verified locally: `git merge-base --is-ancestor f508d92d 29b0f10f` (E1c) and `--is-ancestor 8792f721 29b0f10f` (E1b) both succeed.
- **P2 pre-state:** MCP `feature_flags` at 11:38:07Z — `AVAILABILITY_SOURCE_REFS` `state: absent`, `effective: off`, `valid: true`; registry summary set=2.
- **P3 no active stage:** MCP `epg_status` at 11:38:07Z — `phase: done`, `stage: complete`, remaining 0, failure total 0, `dueAt`/`nextWakeAt` 2026-12-08T16:00:00Z, published run `bc11a1c5-1a16-4be7-a60d-b8b5387f0021` (unchanged pre-flip generation).
- **P4 columns:** production D1 SELECT-only probe (`SOURCE_REFS_PROBE_SQL`) returned `n = 2`, `success: true`, `rows_written: 0`, `rows_read: 1708`.
- **P5 single serving version:** `wrangler deployments list` showed exactly one 100% version (`a27e1425`) at 11:39:58Z and again at 11:40:23Z, immediately before the deploy.

## 2. The deploy race (diagnosed, corrected, recorded)

The flip used the repo-proven path at the serving source: clean worktree at `29b0f10f`, `npm ci`, `npm run build`, then `wrangler deploy --var AVAILABILITY_SOURCE_REFS:on` (Node 22), re-checking the serving version immediately before deploying.

- 11:40:23Z race-check: serving still `a27e1425`.
- 11:40:31.534Z: CI/CD for main merge #1346 (`c39d9ddd`, AIR-839) deployed version `241455b7` at 100% **while the flip deploy was uploading**.
- 11:40:43.350Z version / 11:40:45.487Z deployment: the flip version `f0057794` (script built from `29b0f10f`, plus the variable) became 100%, transiently superseding `241455b7`.

Diagnosis (clean, mechanical): `git diff 29b0f10f c39d9ddd` is exactly #1346 — `src/personal-diary.js`, `src/personal-reassignment.js`, a staged SQL file, docs/tests; no EPG, Discovery, availability or resolver file. AIR-839 is inert/dormant by its own card. No stage was created in the flip window (P3: next wake 16:00Z; the natural acceptance below also keys on stage-creation time, so any surprise there is detected rather than assumed).

Per runbook §4 (second attempt after a clean diagnosis is a recorded executor decision; the prescribed failure action otherwise is rollback/stop), the executor immediately redeployed from the displaced serving source and recorded the decision on the card before any acceptance claim:

- Clean checkout of `c39d9ddd`, rebuild, serving re-checked unchanged (`f0057794`), then `wrangler deploy --var AVAILABILITY_SOURCE_REFS:on` → version **`5931b294-7f99-439b-a338-b69747ae8e97`, deployment created 2026-12-08T11:42:28.936Z, 100%**. `Tf` (first instant the setting was `on`): **2026-12-08T11:40:45Z**; correct serving script (`c39d9ddd`) from 11:42:28Z. No EPG stage creation occurs between the two instants by the P3 schedule, and acceptance still keys on the first stage created after `Tf`.

## 3. Immediate readbacks (R1/R2)

- **R1 — flag live.** MCP `feature_flags`: on `f0057794` at 11:40:55.974Z and again on `5931b294` at 11:42:42.179Z — `AVAILABILITY_SOURCE_REFS` `state: set`, raw `on`, `valid: true`, `effective: on`; registry summary set=3 (was 2): this flag is the only registry change.
- **R2 — settings-only vs the true pre-flip serving version `241455b7` (#1346).** Cloudflare versions API (read-only GETs): script **etag identical** for `241455b7` and `5931b294` (`6110c03f…`) — byte-identical script, built from the same source commit `c39d9ddd`; bindings 23 → 24 with the only difference `+AVAILABILITY_SOURCE_REFS:plain_text`. Handlers, compatibility date, secrets (names), Workflow/D1/R2/metadata bindings and triggers are unchanged (deploy output lists the same five crons and six Workflows). No code, schema, Task, Access or consumer change was made by either deploy beyond restoring/carrying the one approved variable.
- Rollback remains one settings change away (remove the variable, or redeploy `241455b7`): the additive columns and any rows written meanwhile stay unread by legacy readers; no schema rollback is implied.

## 4. What remains unproven (natural acceptance, card in `Верификация`)

Expected trigger: the natural EPG publication due 2026-12-08T16:00:00Z today — the first run whose stage is created after `Tf` — followed by Discovery replay and the binder lap for the same run. No forced run was or will be made for this acceptance. Criteria (runbook §6 as refined by the independent review of #1363):

- **A1** `epg_status`: phase done, stage complete, `published = R ≠ bc11a1c5-…`, failure counters unchanged.
- **A2** SELECT-only aggregates for `R` (`rows_written` must read 0): sealed rows `reference_less = 0`; Discovery subset (`basis='discovery'`) separately `source_tmdb` missing = 0 and reference-less = 0; `attached > 0` overall. Reference-bearing rows left `canonical_film_id IS NULL` are legitimate unattached rows (recorded, not gated to zero).
- **A3** Slot invariant for `R`: duplicate `(channel_id, start_ms)` groups = 0.
- **A4** Same-run Discovery pass **and binder lap** finished (run complete, no remaining chunks, no active lease); partition closes `attached + unattached-with-reference = total` for `R`.
- **A5** Pre-flip generations untouched (rows of `bc11a1c5-…` still all-NULL references). The partition alone does **not** prove absence of stale binding — that rests on the in-statement write guards (offline E1b race fixtures) and the separate E4 parity; production readback does not re-implement the resolver.
- **A6** Resumed-stage or oversize-byte-cap fallback, if it occurs for `R`, is recorded with its factual cause and acceptance re-keys to the next natural qualifying run — not forced, not backfilled.

On success the card moves `Верификация → Готово` with `mark_done` readback; on failure it returns to `В процессе`. E4 parity, E5 consumer cutovers and the temporary setting’s retirement (E6d) remain separate owner-gated cards.
