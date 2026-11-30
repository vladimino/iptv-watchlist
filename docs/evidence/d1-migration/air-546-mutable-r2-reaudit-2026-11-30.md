# AIR-546 mutable R2 re-audit after AIR-275

**Date:** 2026-11-30 UTC. **Work:** [AIR-546](https://trello.com/c/1dRSJEbp) final re-audit after [AIR-275](https://trello.com/c/4x7hH0gI) closed. The 20 November ledger is unchanged: [air-546-mutable-r2-inventory-2026-11-20.md](air-546-mutable-r2-inventory-2026-11-20.md). Maintained diagrams and runbooks stay with [AIR-547](https://trello.com/c/99faXisC).

## Verdict

No live R2 family competes with a D1 domain. The 20 November **migrate** families are either write-retired or refused by a positive marker check (the guards are not one shared "legacy or table absent" rule; see the closure table). The 20 November **retain** families that are still R2-owned stay on those contracts. Letterboxd coordination documents named by [ADR 0222](../../adr/0222-letterboxd-import-coordination-documents-in-d1.md) decisions 1, 3 and 7 moved to `ratings_document` at the AIR-608 flip; raw archives, import receipts, preview objects and admin issuance records stay in R2.

`enrichment/batch-start/` is reachable create-only code. [ADR 0193](../../adr/0193-deferred-batch-start-with-server-issued-key.md) is still **Proposed**. [ADR 0195](../../adr/0195-scheduled-task-id-as-run-owner-label.md) (Accepted) keeps that code available and retires it as the protocol of the four Tasks. The formal status correction of ADR 0193 is [AIR-547](https://trello.com/c/99faXisC), per the owner's assignment on that card. This audit does not accept or edit the ADR, and it does not add a prerequisite. AIR-275 stays closed.

Review correction, 2026-11-30: the first draft of this note treated ADR 0193 as Accepted, called the prediction-aux R2 arm an uninstalled stand-in, listed Letterboxd rated-candidates and chunk intent/receipt as live R2 archive work, sampled mood facets under `enrichment/moods/`, and omitted the closure rows the 20 November matrix already had. Those statements are withdrawn. The HEAD/LIST figures below are unchanged; no new production read was made for the correction.

## Sample boundary

Writer matrix: `main` `a480d1e40d0ebdb64d87c0019c3563246e945a4f` (merge of AIR-697, CI/CD success [46326163460](https://github.com/vladimino/iptv-watchlist/actions/runs/46326163460), completed 2026-11-30 00:02 UTC). The next commit on `main`, `2702ac32` (ADR 0229, docs only), does not change `src/` or `wrangler.jsonc`. Its CI was in progress during the reads. ADR 0229 chooses a D1 prediction work key; its implementation is not in this tree, so it adds no R2 writer here.

Live reads, all `rows_written: 0` and `changed_db: false`: D1 `iptv` (`3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb`) via the account query API, and R2 HEAD/LIST via the read-only snapshot credential (19 HEAD, 7 LIST, 0 GET of bodies). The same token was refused `403` on Workers script deployments, so the serving version id is not in this record. Inference from the green deploy workflow is labelled as such below. No object body, film id, run id or credential is copied here.

## Authority markers (SELECT, 2026-11-30 ~00:10 UTC)

| Marker | Read |
| --- | --- |
| `schema_contract.version` | 56 |
| `film_person_authority` | `d1` / `open` / generation 2 |
| `metadata_cache_authority` | `d1`, cache and mirror generation 45 |
| `prediction_domain_authority` | `d1`, writes `held` (the import fence recorded on 20 November; still not an R2 fallback) |
| `prediction_aux_authority` | `d1` / generation 2 |
| `published_epg_authority` | `d1` / `open` / generation 524 |
| `epg_checkpoint_authority` | `d1` / generation 2 |
| `discovery_authority` | `d1` / `open` |
| `ratings_domain_authority` | `d1` / `open` |
| `owner_review_authority` | `d1`, writes `open`, generation 1 |
| `filter_preset_authority` | `d1` / generation 5 |
| `started_authority` | `d1` / generation 1 |
| `watchlist_authority` | `d1` / generation 3 |
| `watchlist_membership_authority` | `sync` / generation 1 (Letterboxd Sync writes `watchlist_film`; not an R2 store) |
| `letterboxd_admission_authority` | `d1` / generation 2 |

`wrangler.jsonc` binds `DB` and `BUCKET`, sets `PREDICTION_DB_REQUIRED` and `RATINGS_DB_REQUIRED` to `on`, and does not set a `*_DB_OPTIONAL` stand-in. Each family's guard is in the next section. There is no shared rule that an R2 branch runs whenever the marker is legacy or a table is absent.

## Migrate families from 20 November — current status

Guards are per marker, not one fallback:

- **EPG checkpoint** (`epg-checkpoint-d1.js` `readAuthority`, then `worker.js` `saveJSON`): a missing binding is `closed` unless `EPG_CHECKPOINT_DB_OPTIONAL=standin`, which `wrangler.jsonc` does not set. In production a marker mode `r2` returns `closed` (the `r2` state is returned only with that stand-in). `saveJSON` throws `unavailable` on `closed`. On `d1` it writes only `sync.json` through `EpgCheckpointD1.saveRun` and throws `route` for any other checkpoint key, including `watchlist-ingest.json`. Production does not put `sync.json` or `watchlist-ingest.json` to R2.
- **Prediction auxiliary** (`enrichment.js` `auxAuthority`, about lines 1032–1075): after AIR-591 the four families have **no R2 arm**. The function returns only when `prediction_aux_authority` proves `d1` and the domain marker is `d1`. `closed` throws `prediction_aux_closed`. Marker `r2`, a missing or invalid marker, a schema or binding error throws `prediction_aux_unavailable`. `auxRouteWrite` calls `PredictionAux.writeSource` / `writeManifest` and throws `prediction_aux_stage_write_route` for the stage key. The strict zero-scope deletion is [AIR-591 stage A](../prediction/air-591-stage-a-inventory-2026-11-29.md) ([PR #1162](https://github.com/vladimino/iptv-watchlist/pull/1162)): 2,286 pinned keys, then a later list of 0 keys in that scope. This pass only headed `batch-stage.json` and `event-outbox.json` and listed `start-events/` and `stop-events/` (all absent). That is not a repeat of the 2,286-key check.
- **Filter presets** (`filter-presets-d1.js` `readAuthority`): a missing binding is `closed` unless `FILTER_PRESETS_DB_OPTIONAL=standin` (not in `wrangler.jsonc`). `legacy` is that stand-in, or a proven schema below 28 with the preset tables absent. An explicit marker `r2` still serves the R2 object. `d1` never touches R2. An unreadable marker is `closed` (503). A separate case is an absent `FilterPresetsD1` module: `filter-presets.js` `presetAuthority` returns `legacy` when the module is undefined. That is how an isolated test loads the file without the D1 module. It is not the missing-binding path of the bundled Worker, where the module is present and a missing binding is `closed`.
- **Started marks** (`started-d1.js` `readAuthority`, `worker.js` `setStarted`): the same split. A missing binding is `closed` unless `STARTED_DB_OPTIONAL=standin`. `legacy` is that stand-in, or schema below 29 with the tables absent. Explicit `r2` still serves R2. `worker.js` `startedAuthority` returns `legacy` only when `StartedD1` itself is undefined (the isolated test). The request re-reads the marker immediately before an R2 put and returns 503 if the state is now `d1`, `closed` or writes `held`.
- **Letterboxd admission** (`letterboxd-admission-authority.js` `guardLegacyWrite`): the R2 put of `verified-films.json` and of an admission-document key runs only when a fresh read proves legacy `r2` (or the migration absent). `d1`, `closed` and an unreadable marker refuse.

| Family | Production path | Bucket observation (this pass only) |
| --- | --- | --- |
| `ui/filter-presets.json` | Sampled marker `d1` generation 5: no R2 write. R2 remains only for the stand-in/`legacy` and explicit `r2` cases above | Present, 1,526 bytes, Last-Modified 2026-11-20 14:38 UTC |
| `started/<id>.json` | Sampled marker `d1` generation 1: no R2 write. The second marker read still refuses `d1`, `closed` and `held` | Prefix `started/`: 49 objects, listing not truncated. Bodies not read |
| `sync.json`, `watchlist-ingest.json` | Sampled `d1` generation 2: `sync.json` is `EpgCheckpointD1.saveRun`; `watchlist-ingest.json` throws `route`. A production `r2` marker is `closed`, not an R2 put | Both present. `sync.json` 3,530 bytes, 2026-11-21 16:18 UTC. Ingest 78 bytes, 2026-11-21 16:01 UTC |
| `enrichment/view-index.json`, `enrichment/films/<film>/mood-facet.json` | No `put`/`saveJSON`. `casJSON` refuses the view index (`view_index_not_owned`) | View index present, 14,906,381 bytes, 2026-11-21 16:36 UTC. Mood-facet keys were **not** listed. A withdrawn draft counted `enrichment/moods/` (0 keys); that prefix is not the historical key |
| `enrichment/batch-stage.json`, `sources/<run>.json`, `batch-manifest/<run>.json`, `start-events/`, `stop-events/`, `event-outbox.json` | D1 only; R2 arm removed (AIR-591) | Stage and outbox absent; both event prefixes 0 keys. Not a full re-list of sources and manifests |
| `letterboxd/admissions/verified-films.json` | R2 put only after `guardLegacyWrite` proves legacy. Sampled marker `d1` generation 2 | 182,685 bytes, Last-Modified 2026-11-28 09:34:22 UTC. ETag matches the AIR-608 freeze pin `4111f906a7c9602b11fae2b3cc7ee3a0`. Flip `2026-11-28T13:30:58.952Z` recorded the object unchanged ([flip evidence](air-608-a2-flip-2026-11-28.md)) |

Deleting leftover objects of the retired writers is not part of this audit. Their presence does not reopen the writers.

## Letterboxd documents (ADR 0222), split from retained R2

[ADR 0222](../../adr/0222-letterboxd-import-coordination-documents-in-d1.md) decisions 1, 3 and 7, activated by [AIR-608](air-608-a2-flip-2026-11-28.md) (`letterboxd_admission_authority` `d1` generation 2):

- **Moved to `ratings_document`.** `letterboxd/imports/<sha>/rated-candidates.json`, `chunks/<chunk>.intent.json`, `.receipt.json` and `.candidates.json`. At `d1` there is no R2 projection and no R2 fallback. An R2 put of these keys is reached only after `guardLegacyWrite` proves legacy. The keys are not on `ratingsMutableKey`; the D1 path is the explicit admission-document option.
- **Registry.** `letterboxd/imports/registry.json` is a droppable projection. At the cutover it is neither written nor read as authority. This pass headed it: absent. Absence of one key is not a census of every archive sha.
- **Manifest.** `letterboxd/imports/documents-manifest.json` headed absent. The AIR-608 readback stored that manifest in D1 (one key, one part) and recorded the moved R2 cohort empty. This pass did not re-list `letterboxd/imports/<sha>/`.
- **Still R2, not coordination.** Raw ZIP bytes, HTML snapshots, archive import receipts and Preview objects (ADR 0222 decision 3).
- **Still R2, admin issuance.** `admin/actions/letterboxd_archive_apply/v1/*`, `admin/actions/letterboxd_archive_rollback/v1/*` and `admin/actions/letterboxd_identity_retry/v1/*` stay the owner-action idempotency ledger (`admin/letterboxd-archive-apply.js` `lbaActionWrite`). Not admission authority.

## Retain families that are still R2-owned

| Family | Anchor | This pass |
| --- | --- | --- |
| `monitor/state.json` | `monitor.js` CAS, ADR 0095/0097 | 2,744 bytes, Last-Modified 2026-11-30 00:00:37 UTC |
| `epg/catalog-poster-negatives.json` | `discovery.js` CAS, ADR 0063 | 2,189 bytes, 2026-11-27 17:02 UTC |
| `epg/catalog-poster-weekly.json` | `catalog-poster-weekly.js`, ADR 0179 | 907 bytes, 2026-11-29 03:24 UTC |
| `epg/discovery-archive/v1/current.json` | CAS pointer, `worker.js`, ADR 0034. Segments stay create-only | 53 bytes, 2026-11-29 16:02 UTC |
| `uncertain.json` | Derived EPG output | 14,616 bytes, 2026-11-29 16:03 UTC |
| `enrichment/run-diagnostics/*`, `run-diagnostics-settle.json` | Diagnostic projection, not prediction authority | Settle cursor 295 bytes, 2026-11-29 23:22 UTC |
| `epg/resolver-continuation-diagnostics.json` | Continuation diagnostics | 10,770 bytes, 2026-11-29 16:03 UTC |
| `events/discovery-report-faults.json` | Discovery fault spool | Absent at HEAD. The writer remains |
| `epg/discovery-before-canonical.json` and the resolution before-image | Owner maintenance replace, `enrichment.js`. Not authority | Not headed |
| `admin/actions/catalog_policy_exclude/v1/*` | Best-effort receipt after the D1 commit (`discovery-recovery.js` around line 929). Failure is swallowed | Not enumerated |
| `enrichment/benchmarks/*` | Owner experiment route | Not enumerated |
| Immutable fingerprint, prediction version, assessment and profile version objects; raw XMLTV and archive blobs | Create-only | `enrichment/films/` returned 1,000 keys on one page. Not a full census and not mutable authority |
| D1 compatibility mirrors (`programme.json`, `watchlist.json`, `epg/published-generation.json`, `metadata.json`, `admin/owner-reviews.json`, generation copies) | Written by the D1 owners as mirrors. `titles.json` and `people.json` stay blocked while Film/Person is `open` | Published generation pointer present, 77 bytes, 2026-11-29 16:03 UTC |

## Events journal

`events/items/*` is one journal with several producers (worker, poster weekly, Catalog Enrichment ticks, canonical Producer outcomes, Letterboxd slot events). It is **not** uniformly create-only:

- `writeEvent` (`worker.js`): a non-watchlist event goes through `saveJSON` (replace). A watchlist event is merged under an etag compare-and-swap.
- `writeRatingsEvent`: create-only.
- `writeDiscoveryEvent`: create-only, except a `kind: hour` report may replace the same hour's `report_failed` or provisional notice by etag.
- `events/bootstrap.json`: one-time marker. Headed, 33 bytes, Last-Modified 2026-10-19. Item bodies were not listed.

**`events/pub/<id>.json`** ([ADR 0230](../../adr/0230-events-publication-index-in-d1.md), Accepted 2026-11-29, choices 1A and 2A). Dormant. Migration `0057_event_publication.sql` is in the tree; the sampled schema is **56**, so the publication index is not applied. No `BUCKET.put` of `events/pub/` was found in `src/`. The removal path already accepts the key family (`worker.js` around line 1051, `enrichment.js` around line 470) before the object exists. When activated, R2 would keep the payload and the stable key; D1 would own first-visible order. That is not the live writer today, and it does not make today's `events/items/` payloads create-only.

## Discovery admin actions

`DiscoveryAuthority.readAuthority` throws `discovery_unavailable` unless mode is `d1` and cutover is `open` (or the explicit `DISCOVERY_DB_OPTIONAL=standin` path for a domain that is not installed). `wrangler.jsonc` does not set that stand-in. Sampled marker is `d1` / `open`.

`drConfirm` / `drExecute` (`admin/discovery-recovery.js`) call `readAuthority` and, when `gate.ready`, write D1 intents (`putIntent`, `ownerDecision`). They do not catch a throw, so a held, `r2` or unreadable marker fails the request and does not fall through to `drActionWrite`. The R2 puts of `admin/actions/discovery_reconsider/v1/` and `admin/actions/discovery_identity_correct/v1/`, and the R2 observation-index shard/manifest puts in the same file, run only when `DiscoveryAuthority` is absent or `readAuthority` returns without `ready` (the uninstalled stand-in). They are not the production authority. Any objects already in those prefixes are frozen history. This pass did not list them. The catalog-policy receipt above is the live best-effort R2 write that remains.

## Closure delta against the 20 November matrix

Rows below are the dispositions that changed, plus the families the first draft left implicit. Unlisted rows of the 20 November write-site table keep that table's disposition (D1-routed façades, frozen canonical mirrors, create-only blobs, seal staging `epg/seal/<run>/`, generation `discovery-latest.json`, `putKnownLength`). Operator scripts stay outside the Worker graph.

| 20 November row or new family | Owner now | Writer / reader / recovery | Reachability |
| --- | --- | --- | --- |
| `sync.json`, `watchlist-ingest.json` | D1 checkpoint | `EpgCheckpointD1.saveRun` / ingest recorder. Loss of the leftover R2 object is not loss of the checkpoint | Live cron/workflow. Production `readAuthority` returns `closed` for marker `r2`, and `saveJSON` then throws. An R2 put of these keys exists only on the local stand-in |
| Presets, started | D1 | `FilterPresetsD1.commitPresets`, `StartedD1.commitMark`. Recovery is the D1 generation, not the leftover object | Live routes. Missing binding is `closed` unless the named stand-in is set. R2 remains for proven pre-migration `legacy` and explicit marker `r2`. An undefined D1 module (`legacy`) is the isolated test, not production |
| View index, `enrichment/films/<film>/mood-facet.json` | Derived from D1 | No writer. Reader is the derived view. No R2 repair | Writes removed |
| Stage, sources, manifest, start/stop events, outbox | D1 aux | `PredictionAux`. Recovery is the D1 rows. The 2,286-key image was deleted under AIR-591 | Live prediction path. R2 arm removed; any other state throws |
| `verified-films.json` | Frozen evidence; D1 admission | `guardLegacyWrite` then historical `casJSON`. Readers of the object are not a second coordinator | Live only as a refused writer. Object matches the freeze ETag |
| Rated candidates, chunk intent/receipt/candidates | D1 `ratings_document` | Admission-document option at `d1`. R2 put only after legacy proof | AIR-608 flipped. This pass did not list per-archive keys |
| Registry | Frozen projection, not authority | Not written at `d1` | Headed absent |
| Raw archives, preview, import receipts | R2 | Unchanged ADR 0222 decision 3 | Live as archives |
| Letterboxd admin issuance | R2 idempotency ledger | `lbaActionWrite` | Owner routes |
| Discovery reconsider / identity-correct action objects and their R2 index puts | D1 intents when the marker is open | `DiscoveryAuthority.ownerDecision`. R2 puts are stand-in-only | Production `readAuthority` throws otherwise, so those puts are not the live path |
| Catalog policy exclude receipt | Derived receipt | Best-effort put after D1. D1 receipt is the authority | Live, failure swallowed |
| Queue, profile, fingerprint pointers, runs, leases | D1 | `PredictionD1.saveMutable` / `writeQueue` / `writeLease` inside `saveJSON` | Live. With `PREDICTION_DB_REQUIRED=on`, `readPredictionAuthority` throws `prediction_domain_unavailable` on a missing binding, a missing schema, missing tables and marker `r2`. A recognized mutable key has no production R2 fallback. A key that router does not own is a different family (the rows above), not this fallback |
| `events/items/*` | R2 payload journal | Writers above. Watchlist and Discovery-hour reports are mutable; ratings and most tick/producer puts are create-only | Live |
| `events/pub/<id>.json` | Not applied | No put in `src/`. Removal CAS already accepts the key. D1 index is migration 0057, schema sampled 56 | Dormant (ADR 0230). Not a live authority |
| `enrichment/batch-start/` | R2 create-only receipts; ADR 0193 still Proposed | `writeCreateOnly` (`enrichment.js`). Manifest stays D1. Formal ADR status correction is AIR-547 | Code reachable. ADR 0195 keeps the code and is the Tasks protocol |
| `film-localization-repair/air-664/` | R2 create-once checkpoint, ADR 0225 Accepted | `createOnce`. An R2 event is not proof of a D1 effect. Prefix empty | Owner MCP only, dormant until a separate GO |

Prediction `writes=held` is the same import fence the 20 November ledger recorded. Three accepted limits of other cards stay historical and are not reopened: the AIR-591 cleanup left private trees unseen, did not revoke `R2_SNAPSHOT_*` or `R2_RW_*`, and missed the deployment holdpoint while deleting only the pinned allowlist ([stage A](../prediction/air-591-stage-a-inventory-2026-11-29.md)); [AIR-609](../catalog-enrichment/air-609-observe-2026-11-29.md) and [AIR-610](../catalog-enrichment/air-610-enforce-2026-11-29.md) record their own natural-evidence limits.

## `enrichment/batch-start/` and ADR 0193

**Fact.** `writeCreateOnly` puts `enrichment/batch-start/<runId>.json` and `enrichment/batch-start/attempt/<runId>.json` with `onlyIf: {etagDoesNotMatch: '*'}`. A replay does not overwrite. The comment beside `auxAuthority` says these deferred-start receipts stay R2. This pass listed 18 keys under the prefix and did not read bodies.

**What is already decided.** ADR 0193 is **Proposed**. Its header records a 2026-11-21 direction approval (fast asynchronous start, server-issued key) and says the concrete choices await acceptance. ADR 0195 (Accepted 2026-11-22) supersedes ADR 0193 only as the recommended protocol of the four standing Tasks: the deferred Workflow start is no longer that protocol; the code stays available. ADR 0210 (Accepted) extends ADR 0193 decision 9 for the no-progress verdict and does not accept the R2 key contract. The AIR-591 comment is an implementation note, not an ADR acceptance. This note does not change any ADR status.

**What is not a competing authority.** The manifest, stage, sources and outbox are D1-only. These objects do not define the current prediction.

**Disposition.** The owner assigned the historical status correction of ADR 0193 to [AIR-547](https://trello.com/c/99faXisC). This audit records the Proposed status and the Accepted ADR 0195 preservation of the deferred code. It does not wait for an ADR acceptance, does not edit an ADR, and does not make AIR-546 or AIR-547 a prerequisite of the closed AIR-275. The objects are not a second prediction authority. A later cleanup of the 18 keys would be its own owner operation and is not proposed here.

## What this pass did not prove

- The Workers deployment id and the byte identity of the serving script. The API token used for D1 cannot read deployments (`403`). The last completed CI/CD on the sampled commit is the deploy workflow named above; that is workflow evidence, not a live version readback.
- A full bucket inventory. Prefixes were bounded. `enrichment/films/` stopped at one 1,000-key page. Unknown keys outside the headed names and the listed prefixes are not claimed absent. Two Letterboxd HEADs do not prove every moved-document path empty; that claim rests on the AIR-608 readback, which this pass did not repeat.
- That historical leftover objects (`sync.json`, the view index, presets, `started/`) match the D1 rows. Only size, Last-Modified and, for verified-films, the freeze ETag were compared.
- Prediction `writes=held` was not re-diagnosed.

No production write, migration, flag, Task or repair was run.
