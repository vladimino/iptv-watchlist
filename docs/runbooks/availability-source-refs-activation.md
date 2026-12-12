# Availability typed source references: E3 activation plan (`AVAILABILITY_SOURCE_REFS=on`)

**Status: executed 2026-12-08 under [AIR-851](https://trello.com/c/qQWKb04u) and the recorded conditional owner GO (deployment deviation and recovery recorded in the [execution evidence](../evidence/d1-migration/air-851-e3-activation-execution-2026-12-08.md)); evidence delivery pending Controller merge — card in «В процессе», the `Верификация` transition is the Controller’s after delivery; natural-generation acceptance pending after it.** The schema half is already live: migration `0069` was applied on 8 Dec 2026 under [AIR-850](https://trello.com/c/s1l6mDEw) ([apply runbook](availability-source-refs-apply.md), [evidence](../evidence/d1-migration/air-850-0069-apply-2026-12-08.md)); the columns exist and every pre-existing row is reference-less. Code half ([ADR 0248](../adr/0248-availability-is-the-published-generation-related-to-film-id-at-write-and-read-by-film-id.md) decisions 2–5, 12): E1a typed-reference writers ([AIR-846](https://trello.com/c/W8bNBEmt)), E1b guarded binding and Discovery eligibility/binder ([AIR-848](https://trello.com/c/eDTVqEDh)), E1c dormant reader and correction ([AIR-849](https://trello.com/c/vgS5Xhee)) — all delivered inert behind the one setting-and-columns predicate, all merged and deployed before this plan was written.

## 1. The exact operation (nothing else changes)

One Cloudflare Worker settings change on Worker **`iptv`**:

- Add the plain-text variable **`AVAILABILITY_SOURCE_REFS` = `on`** (exactly `on`, lower case, no spaces) and deploy (dashboard: Workers & Pages → `iptv` → Settings → Variables). This is the established mechanism for plain-text Worker variables ([AIR-195 precedent](../evidence/prediction/air-195-writer-activation-readiness-2026-10-27.md)); `wrangler.jsonc` has `keep_vars: true`, so later code deploys preserve the variable and no repository file changes.
- The Worker script, bindings, Workflows, crons, D1 schema and Scheduled Tasks are **unchanged**. The dashboard change creates a new Worker version whose settings differ from the serving version only by this variable; the executor verifies that diff (§4, R2) — a settings-only version, never a code deploy.
- Rollback is the inverse settings change (§7). No migration, no backfill, no forced EPG publication or Discovery run, no Task/Access/flag-other changes, no consumer switch: the E1c by-film reader stays dormant (no route), and the legacy-key bridges remain the only production readers until E4 parity and the E5 cutovers, which are separate cards.

## 2. What `on` activates, and what it does not

Writers run only while the setting is `on` **and** both tables carry the migration-0069 columns (the shared probe `SOURCE_REFS_PROBE_SQL` returns 2); either alone writes nothing. With both, the next natural EPG publication and Discovery replay:

- stage `source_lid` (member Letterboxd id) and `source_tmdb` (only under the `memberTmdbOwners` trust rule) on sealed rows, and copy them at publish;
- write `canonical_film_id` at publish, Discovery assignment and replay as the resolver's survivor or `NULL`, guarded **inside the same statement** by the captured read-set (marker generation, claims/redirects/revisions, retirements, and the effective AIR-624 pair-veto evidence — a ledger-only change invalidates the guard even with unchanged claims/counts/revisions);
- make the shared resolver's verdict (`resolveFilmIdentityBatch` with `pairVeto: true`, the AIR-847 shared predicate) Discovery's eligibility on the active path — every usable admitted Film, not only members/`discovery_admission`;
- run the NULL-only binder in the existing Discovery cheap pass (pinned run, keyset over the partial indexes; never reassigns, unbinds, creates a Film or schedules anything);
- enable the named correction statement behind the same predicate after the owner-gated identity correction's fenced batch.

The shared predicate is applicable in the actual runtime without any Admission activation: the only `pairVeto: true` caller is the availability binder (`src/availability-binding.js`), reached only under this setting; no other caller opts in, so flipping the setting changes no Admission path. Readers do not change: no legacy answer changes, no API field appears.

Two pinned behaviours shape the acceptance window:

- **Stage mode is pinned at stage creation.** A stage keeps the mode of the call that created it; a stage resumed across the flip publishes reference-less, and the generation current at activation is never promoted to ready (ADR 0248 decision 12). The first *complete* generation is therefore the first run whose stage was **created after** the flip instant, not merely the first publish after it.
- **Oversize stages stay reference-less.** A stage whose extended statements would exceed the existing byte caps publishes exactly as before; the next normal publication restores coverage. A patched run (`patchProgramme`) never writes references.

## 3. Preconditions — fresh at execution; stop if any fails

Re-read live immediately before the operation (proposal-time pins are in the [dated evidence](../evidence/d1-migration/air-851-e3-activation-proposal-2026-12-08.md); they do not carry over):

- **P1 — serving code contains E1b/E1c.** The version serving 100% was deployed from a `main` commit that contains the E1c merge (`f508d92d`, [AIR-849](https://trello.com/c/vgS5Xhee)) and the E1b merge (`8792f721`, [AIR-848](https://trello.com/c/eDTVqEDh)). Check: `wrangler deployments list` → serving version's deploy message names its merge commit; `git merge-base --is-ancestor f508d92d <that commit>` and `--is-ancestor 8792f721 <that commit>` both succeed. (Proposal-time serving version: `0934560b-5c71-4a25-8367-ecba61c777b3`, 100% from 2026-12-08T10:44:26Z, deploy #1354.)
- **P2 — expected pre-state.** MCP `feature_flags` reads `AVAILABILITY_SOURCE_REFS` as `state: absent`, `effective: off` (any set value, including `off`, is acceptable only if `effective: off` — then the operation is a value change to `on`, same readbacks).
- **P3 — no stage is being created.** MCP `epg_status` shows `phase: done` / `stage: complete` (no active stage claim): the preferred window is between publications (EPG is due daily 16:00 UTC / 17:00 Madrid). If a stage is active at GO time, either wait for publication to finish or proceed knowing that stage publishes reference-less and the first complete generation shifts by one cycle (§6 keys on stage creation after the flip, so acceptance stays well-defined either way).
- **P4 — columns present.** A SELECT-only probe of `SOURCE_REFS_PROBE_SQL` on production D1 returns `n = 2` (schema v69 or later; columns probe governs, not the version number).
- **P5 — old code excluded.** The serving version at flip time is the only 100% version (`wrangler deployments list`); in-flight Workflow instances started under the previous version finish under their pinned settings/stage mode — that is expected and is exactly why acceptance keys on the first stage created after the flip. No rollback to a pre-E1b code version may be performed between GO and acceptance without re-checking P1.

## 4. Operation and immediate readback

1. Account holder sets the variable per §1 and deploys the settings change. Record: flip instant `Tf` (UTC), new version id.
2. **R1 (flag live):** MCP `feature_flags` → `AVAILABILITY_SOURCE_REFS` reads `state: set`, raw `on`, `valid: true`, `effective: on`.
3. **R2 (settings-only version):** `wrangler deployments list` shows the new version at 100%; `wrangler versions view <newId>` bindings differ from the previous serving version only by the added plain-text variable (same script). If the script differs, stop and roll back (§7) — this operation must never smuggle a code deploy.

Stop conditions at this step: R1 not `on` after the deploy settles → remove the variable (§7) and stop; R2 violated → remove the variable and stop. Report either outcome on the card; do not retry the settings change blindly — diagnose first (a second attempt after a clean diagnosis is a new executor decision, recorded on the card).

## 5. GO text (the exact owner decision requested)

> GO for AIR-851 E3, exactly as in `docs/runbooks/availability-source-refs-activation.md`: set Worker variable `AVAILABILITY_SOURCE_REFS=on` on Worker `iptv` (settings-only version, no code/schema/Task change), after fresh preconditions P1–P5; readbacks R1–R2; then natural acceptance only (next EPG publication + Discovery replay, no forced run, no backfill, no consumer switch); rollback = remove the variable. E4 parity and E5 cutovers are separate.

## 6. Natural acceptance (no forced run, no backfill)

Observe the normal schedule. Let `R` be the first run whose stage was created after `Tf`. EPG due time is read live from `epg_status` (`dueAt`; proposal-time: daily 16:00 UTC); if the flip lands before that day's stage creation, `R` is that day's run, otherwise the next day's. Acceptance completes when **all** of the following hold for `R`, each from a named read (bounded aggregates only; no payloads, ids of Films or titles in evidence):

- **A1 — publication complete.** `epg_status`: `phase: done`, `stage: complete`, `published = R`, `R` different from the pre-flip published run (proposal-time: `bc11a1c5-1a16-4be7-a60d-b8b5387f0021`), `failure.total` unchanged (0 at proposal time).
- **A2 — complete references.** SELECT-only aggregates on `published_epg_show` for `R`, split by `basis = 'discovery'` vs sealed:
  `total`, `reference_less = SUM(source_lid IS NULL AND source_tmdb IS NULL)`, `attached = SUM(canonical_film_id IS NOT NULL)`.
  Require `total > 0`, `reference_less = 0` in both subsets (sealed rows carry at least `source_lid`; Discovery rows carry `source_tmdb`), and `attached > 0` overall. Rows with a reference but `canonical_film_id IS NULL` are legitimate unattached rows (resolver-refused or awaiting the binder); their count is recorded, not gated to zero. `attached = 0` with `reference_less = 0` means the binding path never ran — stop and investigate before accepting.
- **A3 — slot invariants.** No duplicate slot in `R`: `SELECT COUNT(*) FROM (SELECT 1 FROM published_epg_show WHERE programme_run_id = R GROUP BY channel_id, start_ms HAVING COUNT(*) > 1)` = 0 (sealed rows are deduped by `(channel, start)` at staging; Discovery's guarded insert discards duplicate slots — both unchanged by activation).
- **A4 — Discovery replay/binder landed.** Discovery's pass for `R` is finished (its status read shows the run complete with no remaining chunks and no active lease), so replay assignments and the binder had their natural pass over `R`. Re-run A2 after that pass; the partition must close: `attached + unattached-with-reference = total` (equivalently `reference_less = 0` still holds — the binder only moves `NULL → survivor`, it never invents or drops a reference).
- **A5 — no stale binding, no backfill.** Pre-flip generations are untouched: for the proposal-time published run `bc11a1c5-…`, `SUM(source_lid IS NOT NULL OR source_tmdb IS NOT NULL OR canonical_film_id IS NOT NULL) = 0` still (it stays reference-less and never reads ready). Stale-attachment absence is structural, read back as the closed partition in A4 plus the in-statement guard: an identity that moved between resolve and write writes `NULL`, never a stale survivor, and nothing re-attaches automatically (offline race fixtures for E1b cover claim-move and ledger-only veto; production readback deliberately does not re-implement the resolver in SQL).
- **A6 — oversize exception is visible, not silent.** AIR-851: the chunk layout reserves `SHOW_REFS_RESERVE_BYTES` (72) per show row for the references, independent of the setting, so an ordinary large stage no longer exceeds `CHUNK_BYTES` when widened (the first three natural runs after activation did: a chunk of ~545 shows and 13 documents measured 987.5 kB legacy and ~1.011 MB extended). Only a genuinely oversized unit now falls back. Every requested stage without references names a bounded reason: the `epg_source_refs_fallback` Worker log line and `refsReason` of the publish result are `setting_or_columns`, `resumed`, `layout_statement` or `layout_bytes`. Chunk boundaries changed once with this fix; a stage left half-written by the pre-fix code and resumed by the fixed code is refused as a conflict, which only a publication straddling the deploy can meet. If `R` legitimately publishes reference-less because its extended stage exceeded the existing byte caps, A2 fails for `R` and acceptance moves to the next natural run; the stage/byte evidence is recorded on the card. That is the documented limitation, not a defect and not a reason to force a run.

Transitions are the Controller’s, in order: the card stays in `В процессе` until this evidence is delivered (independent review, merge, CI/CD), then moves to `Верификация` until A1–A5 are observed; it is not Done on the settings change alone. A documented resumed-stage/oversize fallback (A6) re-keys acceptance to the next natural qualifying run and is not an implementation failure. E4 (parity on `R`) is a separate L0 card; consumer cutovers (E5) and the setting's own retirement (E6d, [removal card](https://trello.com/c/yucHCReo)) keep their own gates and owner decisions.

## 7. Rollback

Remove the `AVAILABILITY_SOURCE_REFS` variable (dashboard → Delete variable → Deploy), then read back `feature_flags` = `absent`/`effective: off`. Effect: reference/attachment writes stop from the next stage creation; a stage already created in references mode still publishes with them (mode pinned at creation) — harmless while every reader is legacy/dormant, and the rows stay readable by the dormant reader later. Attached values already written stay written; no schema rollback, no marker move, no code revert is needed or implied. Rolling back never un-attaches a row and never backfills or deletes anything.

## 8. Failure handling

- R1/R2 failure → §4 stop + rollback, report on the card; the generation schedule is unaffected (setting off = today's behaviour byte for byte).
- A2 `reference_less > 0` on `R` → check stage-creation time vs `Tf` first (a resumed pre-flip stage explains it; acceptance re-keys to the next run). If `R`'s stage was created after `Tf` and still reference-less, record the stage evidence (byte-cap fallback vs unexpected) on the card; rollback only on owner decision — an oversize fallback self-heals next cycle, an unexplained one does not get forced.
- A2 `attached = 0` → binding path did not run: stop acceptance, keep the setting only if the owner so decides after diagnosis; rollback is §7.
- Publication/Discovery natural failure unrelated to references (existing failure counters move) → follow the existing incident runbooks; this activation adds no new writer and must not be “fixed” by forcing runs.

Documentation impact: this runbook, the [availability reference](../reference/domain/film-availability.md), [EPG and availability](../architecture/epg-and-availability.md), the [feature-flag register](../reference/feature-flags.md), [deployment](deployment.md) and the dated [proposal evidence](../evidence/d1-migration/air-851-e3-activation-proposal-2026-12-08.md).
