# AIR-872: disposition of the legacy projector's residual fences, rows and tables (23 December 2026)

[AIR-872](https://trello.com/c/OVbPIsEO) · planning only · offline reading of `main` `ddbcab3ab7286595383b6b4a5c1a59f0992b2fb9` plus one local `node build.mjs` to decide what is bundled. No production read or write, no migration, no code change, no number reserved. Every row state in production is therefore **unobserved** here; the apply gates below require it to be read.

Inputs: [AIR-749 audit §6.1 and §9](air-749-d1-native-architecture-audit-2026-12-04.md); the accepted target disposition "Shared projector residue" of [ADR 0237](../../adr/0237-d1-native-target-architecture.md) decision 8.

## Result

| Object | Verdict |
| --- | --- |
| `projection_run` (table) | **Live shared infrastructure. Keep, no rename.** |
| `projection_run` row `enrichment` | Residue. Nothing writes it. Every reader treats a missing row as "not running". |
| `projection_state` | Residue. Only reader is a function with no caller. |
| `projection_fence` | Residue. Only referenced by SQL constants of a removed writer. |
| `projector_window` | Dead writer, **live readers inside Discovery and EPG write paths**. Removing them changes Accepted contracts ([ADR 0103](../../adr/0103-projector-exclusive-window.md), [ADR 0162](../../adr/0162-d1-only-authority-retire-rollback-toolchain.md) decision 4 and others, section 8) and a public status answer. |

"No writer" below means: no call site in `src/` or `scripts/` at the pinned commit. Tests do call some of these functions.

## 1. `projection_run`, per row family

The table is created by `migrations/0004_projection_state.sql:19`; migration `0088_catalog_enrichment_episode.sql:27` adds `attempt_gen`. The episode triggers and reporting columns it can carry are described in `src/catalog-enrichment-episode.js:41-45,60-62`.

| Row (`projection`) | Writers | Readers and fences | Owner | Disposition |
| --- | --- | --- | --- | --- |
| `catalog_enrichment` | `src/catalog-enrichment-store.js:187-192` (acquire), `:233` (renew), `:241` (release); episode `src/catalog-enrichment-episode.js:145,151,153`, `src/catalog-enrichment-episode-d1.js:226-261` | write fences `src/catalog-enrichment-plan.js:68`, `src/catalog-enrichment-drain.js:38`; `src/catalog-enrichment-workflow.js:99,153,253`; receipt attribution `src/canonical-receipt-measure.js:88-94`; `src/admin/settings.js:106`; both activations (`src/catalog-enrichment-activation.js:95`, `src/person-enrichment-activation.js:100`); admission `src/catalog-enrichment-episode-admission.js:39` | Catalog Enrichment ([ADR 0244](../../adr/0244-universal-film-enrichment-lifecycle-and-receipt-measured-provenance-accounting.md), [ADR 0247](../../adr/0247-catalog-enrichment-episode-is-a-domain-entity-with-one-generation-counter.md)) | **Keep** |
| `catalog_enrichment_run` | `src/catalog-enrichment-workflow.js:106-118` | `:90,:120,:244`; `src/catalog-enrichment-store.js:637` | Catalog Enrichment | **Keep** |
| `person_enrichment_metrics` | `src/person-enrichment-store.js:218` (hourly claim) | same statement | Person Enrichment | **Keep**. Not a lease row (`lease_id` stays NULL). Added after the audit |
| `person_enrichment_ai_cursor` | `src/person-enrichment-store.js:235` | `:227` | Person Enrichment | **Keep**. Same remark |
| `enrichment` | **none** (the offline seed was the last one and is deleted) | `src/d1-enrichment.js:30` (no caller); `src/canonical-producers.js:390-393` (module not bundled); operator scripts `scripts/discovery-production.mjs:273`, `metadata-cache-production.mjs:255`, `published-epg-production.mjs:335`, `ratings-domain-production.mjs:141`; preflights `scripts/schema-preflight.mjs:48`, `film-person-0019-preflight.mjs:77`, `film-person-0020-preflight.mjs:100` | retired projector | **Retire the row.** No code predecessor is needed: an absent row reads as free or idle in each reader |

Table-wide readers that stay: `scripts/d1-migration-window-production.mjs:650,934` (any live lease), `:641-655` (column facts and digest), `src/catalog-enrichment-store.js:195` and `src/catalog-enrichment-episode-d1.js:21` (column probes).

The audit §6.1 also proposed relocating the live rows to a better-named table. This plan does **not** carry that forward: the card allows a rename only when justified, ADR 0244 keeps the lease row "untouched", and a move would touch every fence above, its triggers and the episode generation for a naming gain only.

## 2. `projection_state`

| Use | Evidence | Disposition |
| --- | --- | --- |
| Writers | none. `scripts/d1-projection-seed.mjs`, `scripts/d1-backfill.mjs` and `scripts/offline-import.mjs` were deleted by AIR-875 ([PR #1351](https://github.com/vladimino/iptv-watchlist/pull/1351)) | nothing to retire |
| Read | `src/d1-enrichment.js:31,37` inside `d1EnrichmentStatus`, bundled by `build.mjs:500`, called by no route | retire with the file (F1) |
| Replacement | sync clocks live in `film_sync_state`, written by the canonical Film adapters ([schema reference](../../reference/data/d1-schema.md)). The change keys have no consumer and need no replacement | proven by absence of a reader |
| Table | `migrations/0004_projection_state.sql:10` | drop in F3 |

## 3. `projection_fence`

| Use | Evidence | Disposition |
| --- | --- | --- |
| SQL that would write it | `src/film-person-authority.js:236,238` (`PROJECTOR_MARKER_GUARD`, `PROJECTOR_LEGACY_GUARD`), returned by `projectorGuard` `:254-257`; the module is bundled, the function has no caller | retire (F1) |
| Related dormant fence | `src/canonical-producers.js:100-103` `projectorFence` (module not bundled; uses `PROJECTOR_MARKER_CONDITION`, not the table) | retire (F1) |
| Table names probed | `src/d1-enrichment.js:20-21,34` requires all three projector tables | retire with the file |
| Replacement | canonical writes are fenced on the `d1`/`open` marker by the canonical adapters | live today |
| Table | `migrations/0004_projection_state.sql:29` | drop in F3 |

## 4. `projector_window`

One seeded row (`migrations/0018_projector_window.sql:31-40`). The code treats an **absent table as no window** (`src/discovery-authority.js:545,549-553,632`).

### 4.1 Writers: dead

`requestProjectorWindow`, `grantProjectorWindow`, `releaseProjectorWindow` (`src/discovery-authority.js:2668-2717`) are bundled and exported, and have no caller outside `tests/`. No new window can be requested.

### 4.2 Readers and fences: live

| Path | Evidence | Effect today | F2 action |
| --- | --- | --- | --- |
| SQL fragments | `src/discovery-authority.js:391-394` | refuse writes while `requested` or `held` | remove |
| Lease acquisition | `:2597`, `:2636-2638` | refused, typed busy `projector_window` | remove |
| Lease-free generation writers | `:2544`, `:2570`, `:2577` (`windowHeldGuard`) | refused while `held` | remove |
| Rearm and recovery writers | `:2756` (`rearmWindowSql`), used at `:2766-2775`, `:2788-2796` | refused while `held` | remove |
| Refusal typing | `:403-407`, called at `:2775,:2796,:2819,:2960` | turns a fence failure into a wait | remove |
| Pause owner and gates | `:471-472`, `:499-502` | hold owner in the pause answer; window gate of the rollover preflight | remove together with the preflight row below |
| Rollover preflight | `src/discovery-workflow.js:1479-1480` (blocker `projector_window`, unknown `projector_window_unreadable`), `:1502` (`gates.window` in the operator view); `tests/discovery-workflow-rollover.mjs:113-127` | a `dry_run` or apply of `discovery_workflow_rollover` is refused | remove the window blocker and unknown; ADR 0164 decisions 1 and 2 name this gate |
| Public operational status | `src/discovery.js:2905-2907` returns `projectorWindow` in the `view=operational` answer of `GET /api/enrichment/pipeline/status` (alias `discovery/status`) and MCP `epg_pipeline_status`; `tests/discovery-operational-status.mjs:141-142` | public output field; `idle` in production unless a row is stored otherwise | see 4.5 |
| Snapshots | `src/discovery-authority.js:2848,:2862`, `:2884,:2907` | source of the public field and of status reads | remove the row reads |
| Table probe | `:21`, `:535`, `:545`, `:549-553`, `:632` | optional-table detection | remove; `tests/air-968-schema-probes.mjs:40,70` pins this SQL |
| EPG publication | `src/worker.js:2856`, `:2875`, `:2880-2886` (`epgWindowPrecheck`), `:2888-2891`, `:2904-2908` | EPG step answers busy | remove the window branches; `lease_held` and `lost_race` answers stay. The fallback of `:2890` names every other kind `projector_window`: pick the new fallback deliberately |
| Discovery hop and Workflow | `src/discovery.js:2450,2495`; `src/discovery-workflow.js` (`windowBusy` returns from `:668` on, retry at `:1156-1166`); `src/watchlist-discovery-intent.js:61`; `src/discovery-event-visibility-d1.js:88,128` | wait for the window | remove producers of the reason, keep decoding (4.3) |
| Frozen-mirror write | `src/canonical-catalog-reader.js:35-44`, reached from `src/worker.js:199` | returns before the read whenever the marker is `d1`, so reachable only in the local stand-in | remove |
| Readiness (not bundled) | `src/canonical-producers.js:394-401`, class `src/canonical-readiness-classes.js:15` | offline and tests only | remove |
| Migration-window operator | `scripts/d1-migration-window-production.mjs:178`, `:211`, `:282`, `:287` | requires the quiet fact from version 18 | **must change before the table is dropped**: with the table gone the fact is missing and every later window stops as `state_unreadable`. Give the requirement an upper bound or remove it |
| Old preflights | `scripts/film-person-0019-preflight.mjs:63,78,190-193`, `film-person-0020-preflight.mjs:30,101,205-208` | 0019 and 0020 are applied | retire with their tests and apply-runbook command lines, or mark historical |

### 4.3 Stored values: keep decoding

| Stored value | Evidence | Condition to remove |
| --- | --- | --- |
| Fault-ledger tuples store the **index** of the reason | `src/discovery-workflow.js:348-349` (append-only list), decode `:387-400`; keys `:340,:369-370`; census `scripts/discovery-ledger-census.mjs:12` | the three `events/discovery-report-faults*.json` objects are retired by their owner stream ([AIR-798](https://trello.com/c/9vEcknGp)). Even then keep the list positions |
| Close reason on stored notices | `src/discovery-workflow.js:339` | same |
| Stored Workflow record reason | `src/discovery-workflow.js:1180` (recovery allowlist), `:663` | no stored record carries it (production read, not done here) |
| Soft-wait vocabulary | `src/domain/epg-priority-pause.js:15,32` | keep; harmless, and it is the pure contract of [ADR 0135](../../adr/0135-epg-priority-discovery-pause.md) |

### 4.4 Replacement

None is needed: the window existed to give the enrichment projector a stable Discovery generation, and the projector is gone ([ADR 0155](../../adr/0155-retire-enrichment-projector-cron.md)). `discovery_lease`, the generation fence and the EPG-priority pause are independent of it and stay.

### 4.5 The public field and busy answer

`projectorWindow` belongs to the operational view of [ADR 0115](../../adr/0115-discovery-operational-status-view.md) (decision 2 names the projector window as one of its records), answered with `schemaVersion: 1`. No consumer of the field was found in `src/` or `public/`; external callers of the API and MCP tool cannot be enumerated from the repository.

**Recommendation for F2:** stop reading the row and keep the field as the constant `{state:'idle',expiresAt:null}`, which is exactly what an absent table answers today; drop it only with the next `schemaVersion` of that view. The alternative, removing it at once, changes a published shape for a naming gain.

`busyKind: projector_window` can no longer be answered after F2. F2 updates the documents that describe it: [MCP reference](../../reference/api/mcp.md) (line 125), [Scheduled Tasks](../../reference/scheduled-tasks.md) (line 126), [Enrichment API](../../reference/api/enrichment.md) (line 343), and the window wait in [Events](../../reference/domain/events.md) (line 104), [scheduling](../../architecture/scheduling-and-orchestration.md) and [observability](../../architecture/observability-and-failures.md).

## 5. Scripts, build, diagnostics, registry

- **Bundled:** `src/d1-enrichment.js` (`build.mjs:500`), `src/discovery-authority.js` (`scripts/bundle-scope.mjs:68`), `src/film-person-authority.js`, `src/canonical-catalog-reader.js`. **Not bundled:** `src/canonical-producers.js` (absent from the local build).
- **Reader registry:** `src/canonical-catalog-reader.js:1365` names `src/d1-enrichment.js` as an unmoved `exception` reader. F1 removes the entry with the file.
- **Diagnostics:** `/api/d1/status` no longer reads the projector tables. No admin page, MCP tool or monitor names `projection_state` or `projection_fence`. The window **is** visible outside: the operational status field `projectorWindow` (API and MCP `epg_pipeline_status`), the `busyKind` of `epg_sync_step`, and the blockers and `gates.window` of `discovery_workflow_rollover` (sections 4.2 and 4.5).
- **Runbooks:** `film-person-0019-apply.md`, `film-person-0020-apply.md` (preflight rows 8-9 and the preflight scripts) and `film-person-h1-load-package.md` (lines 94-95) still print queries of `projector_window`. They describe applied or completed operations: F2 marks them historical when it retires the scripts, and F3 confirms none reads as executable against a dropped table. `film-person-baseline.md` (operator steps naming the `enrichment` lease and the window) and `film-person-prepared-loader.md` (lines 40 and 72) are marked historical the same way. The two `d1-projector-*` runbooks are already marked superseded.
- **Migration registry:** applied files `0004`, `0018`, `0019` (`:34`), `0022` (`:25`) name these tables in DDL or predecessor guards and are **immutable**. `migrations/on-hold/0061_catalog_enrichment_episode.sql` alters `projection_run`; it stays frozen history. `migrations/staged/catalog-enrichment-episode.sql` is the applied 0088 source. `scripts/d1-migration-window-*reference.json` are dated snapshots and are not edited.
- **Offline:** `scripts/epg-commit-memory-profile.mjs:232` applies `0004` to a scratch database; unaffected.
- **AIR-875 boundary:** the seed, backfill and offline importer that the audit listed as retirement prerequisites are already gone and the D1 HTTP adapter lives in `scripts/d1-adapter.mjs`. `src/enrichment-projection.js` (still bundled, `build.mjs:438`) was deliberately left by that work; it owns no table, row or fence here and is **out of this card**.

## 6. Boundaries

- [ADR 0244](../../adr/0244-universal-film-enrichment-lifecycle-and-receipt-measured-provenance-accounting.md) / Catalog and Person Enrichment: every live `projection_run` row and `attempt_gen`. Untouched.
- [ADR 0238](../../adr/0238-canonical-producer-fast-recovery-on-the-existing-tick-and-unbounded-epoch-identity.md): producer chain leases and EPG attribution. It names none of the objects retired here.
- Discovery: owns the F2 edits in its files; behaviour of lease, generation fence and pause is unchanged.
- Events (AIR-798): owns the fault-ledger objects. F1 to F3 do not wait for it.

## 7. Follow-up graph

```
F1 (code) ──┐
            ├──> F3 (schema + one row, separate apply card)
F2 (code) ──┘
F4 (stored-value decode): after the Events fault spool is retired; optional, not a card now
```

F1 and F2 are independent of each other. No other domain is a predecessor.

| Step | Scope | Predecessor and gates | Done when |
| --- | --- | --- | --- |
| **F1** Retire projector status and marker-guard residue | `src/d1-enrichment.js`, `build.mjs:500`, registry entry `:1365`, `PROJECTOR_*`, `projectorGuard`/`projectorHolds`/`projectorExpectation`, `projectorFence`, the `enrichment` lease read in `canonical-producers.js:389-393` with its `projector_lease_live` and `projector_lease_unreadable` classes (`canonical-readiness-classes.js:14`) and their cases in `canonical-readiness-classes.mjs:37`, `canonical-handoff-readiness.mjs:80,166,170` and `canonical-producers.mjs:372`; tests `d1-enrichment.mjs`, `projector-marker-guard.mjs`, `d1-status-context.mjs` and the schema assertions built on it in `prediction-domain.mjs` and `published-epg.mjs`; test manifests; other tests that list `src/d1-enrichment.js` | none | bundle carries no reference to `projection_state` or `projection_fence` |
| **F2** Retire the projector window in code | sections 4.2 and 4.5, including the `projector_window_*` readiness classes (`canonical-readiness-classes.js:15`) and the historical marks on the film-person runbooks; tests `projector-window.mjs`, `projector-window-epg.mjs` (move any `lease_held`/`lost_race` coverage that only they hold first), `epg-priority-gate.mjs` window cases; docs that describe the fence | Owner accepts the ADR amendment of section 8. Before deploy: an authorized read shows the row `idle` or expired | no SQL statement in the bundle names `projector_window`; old stored reasons still decode; the public field behaves as section 4.5 decides |
| **F3** Drop `projector_window`, `projection_state`, `projection_fence`; delete the `enrichment` row with a guarded statement | new numbered migration under the [global D1 schema delivery policy](../../process/agent-workflow.md#global-d1-schema-delivery-from-migration-0068); its own operator section and reference snapshot | F1 and F2 deployed, including the operator change; no Workflow instance started before F2 still running; live preflight: row idle, `enrichment` lease not live, table counts recorded; exact Owner GO | tables and row absent, live `projection_run` rows unchanged, next enrichment, Discovery and EPG runs normal |

Rollback: code from before F2 treats an absent window table as no window, and code from before F1 calls none of the dropped-table readers, so a code rollback after F3 does not need the tables back. A rollback to before F2 would make the migration-window operator stop as `state_unreadable`; that is fail-closed.

## 8. Accepted-contract impact

- F1 and F3 for the `0004` tables and the row follow ADR 0237 decision 8 and [ADR 0155](../../adr/0155-retire-enrichment-projector-cron.md). No new record.
- F2 and the window drop **do** materially change Accepted contracts. One owner-approved amending or superseding ADR is needed before F2 merges; it is not written here. It has to cover:

| Accepted record | Clause | Effect of F2 and F3 |
| --- | --- | --- |
| [ADR 0103](../../adr/0103-projector-exclusive-window.md) | the window protocol; lifecycle note: table and held-window fence remain in force | retired whole |
| [ADR 0162](../../adr/0162-d1-only-authority-retire-rollback-toolchain.md) | decision 4 keeps "the Discovery `projector_window` fence" | that item is withdrawn; the rest of decision 4 stays |
| [ADR 0135](../../adr/0135-epg-priority-discovery-pause.md) | decision 5: closed `reason` list includes `projector_window`, and `epg_priority` wins when both apply | the reason and the precedence sentence are withdrawn; the pause is unchanged |
| [ADR 0164](../../adr/0164-controlled-discovery-workflow-rollover.md) | decision 1: preflight reads the window; decision 2: `eligible` requires no active window | the window read and condition are withdrawn; every other condition stays |
| [ADR 0115](../../adr/0115-discovery-operational-status-view.md) | decision 2: the operational view reads the projector window | the record is no longer read; the field follows section 4.5 |

Mentions the same record should acknowledge, without reopening them: [ADR 0155](../../adr/0155-retire-enrichment-projector-cron.md) (decision 4 and its later disposition keep the table and fence), [ADR 0175](../../adr/0175-epg-priority-holds-until-run-complete.md) (decision 7 lists the window as unchanged), [ADR 0118](../../adr/0118-discovery-report-failure-notice.md) (the hourly close waits the window). Also [ADR 0141](../../adr/0141-producer-workflow-chain-protocol.md) (accepted as a design; it lists an open projector window among the signals the producer yields to, and V-13).

ADR 0237 does not do this by itself. Its decision 8 allows the reader fences to go once writers and readers are removed, while its decision 9 retains ADR 0162 decisions 1 to 5 as written and changes no other record without an explicit amendment.
