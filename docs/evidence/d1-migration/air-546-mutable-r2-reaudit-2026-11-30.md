# AIR-546 mutable R2 re-audit after AIR-275

**Date:** 2026-11-30 UTC. **Work:** [AIR-546](https://trello.com/c/1dRSJEbp) final re-audit after [AIR-275](https://trello.com/c/4x7hH0gI) closed. The 20 November ledger is unchanged: [air-546-mutable-r2-inventory-2026-11-20.md](air-546-mutable-r2-inventory-2026-11-20.md). Maintained diagrams and runbooks stay with [AIR-547](https://trello.com/c/99faXisC).

## Verdict

No new mutable R2 family competes with a D1 domain. The families the owner marked **migrate** on 20 November are either write-retired or refused on the production path while their authority marker is `d1`. The families marked **retain** are still the live R2 writers, under the same accepted contracts. Families that appeared after 20 November (`enrichment/batch-start/`, Catalog Enrichment and Producer event delivery, the AIR-664 localization checkpoint) already have Accepted ADRs that keep R2 as create-only delivery or recovery artifacts, not as a second domain authority.

No new owner decision is requested. No implementation or cutover card is opened. Leftover R2 objects from retired writers are historical bytes, not a live authority.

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

`wrangler.jsonc` binds `DB` and `BUCKET`, requires prediction and ratings D1, and does not set a `*_DB_OPTIONAL` stand-in. R2 branches of migrated keys run only when the marker is the legacy mode or the table is absent.

## Migrate families from 20 November — current status

| Family | Production path at marker `d1` | Bucket observation |
| --- | --- | --- |
| `ui/filter-presets.json` | `filter-presets.js` writes R2 only when authority is not `d1` | Object still present, 1,526 bytes, Last-Modified 2026-11-20 14:38 UTC (before the D1 cutover) |
| `started/<id>.json` | `worker.js` `setStarted` puts R2 only when not D1 | Prefix `started/`: 49 objects, listing not truncated. Not re-read |
| `sync.json`, `watchlist-ingest.json` | `saveJSON` routes the checkpoint to `EpgCheckpointD1` and throws if a caller still targets `watchlist-ingest.json` while the marker is `d1` (`worker.js` route) | Both objects present. `sync.json` 3,530 bytes, Last-Modified 2026-11-21 16:18 UTC. Ingest 78 bytes, 2026-11-21 16:01 UTC |
| `enrichment/view-index.json`, mood facets | No `put`/`saveJSON` of either key. `casJSON` refuses the view index (`view_index_not_owned`) | View index still present, 14,906,381 bytes, Last-Modified 2026-11-21 16:36 UTC. Prefix `enrichment/moods/`: 0 keys |
| `enrichment/batch-stage.json`, `sources/<run>.json`, `batch-manifest/<run>.json` | `PredictionAux` when aux authority is `d1`; R2 is the uninstalled stand-in | `batch-stage.json` absent |
| `enrichment/start-events/`, `stop-events/`, `event-outbox.json` | No R2 put. Delivery is the D1 outbox | Both prefixes 0 keys. `event-outbox.json` absent |
| `letterboxd/admissions/verified-films.json` | `guardLegacyWrite` refuses the put unless the marker is legacy `r2` | Present, 182,685 bytes, Last-Modified 2026-11-28 09:34:22 UTC. ETag matches the AIR-608 freeze pin `4111f906a7c9602b11fae2b3cc7ee3a0`. Flip to `d1` generation 2 was 2026-11-28 13:30:58 UTC and recorded the object unchanged. `letterboxd/imports/registry.json` and `documents-manifest.json` absent |

Deleting those leftover objects is not part of this audit and is not proposed. A delete would be a separate owner operation. Their presence does not reopen the writers.

## Retain families — still the R2 writers

Unchanged from the accepted 20 November disposition, and still reached from the Worker graph:

| Family | Anchor | Live metadata |
| --- | --- | --- |
| `monitor/state.json` | `monitor.js` CAS | 2,744 bytes, Last-Modified 2026-11-30 00:00:37 UTC |
| `epg/catalog-poster-negatives.json` | `discovery.js` CAS (ADR 0063) | 2,189 bytes, 2026-11-27 17:02 UTC |
| `epg/catalog-poster-weekly.json` | `catalog-poster-weekly.js` (ADR 0179) | 907 bytes, 2026-11-29 03:24 UTC |
| `epg/discovery-archive/v1/current.json` | CAS pointer, `worker.js` (ADR 0034) | 53 bytes, 2026-11-29 16:02 UTC. Segment bytes stay create-only |
| `events/items/*`, `events/bootstrap.json` | Journal create/CAS, including Catalog Enrichment ticks, canonical Producer outcomes and Letterboxd slot events. Same journal, new producers | Bootstrap 33 bytes, Last-Modified 2026-10-19. Item bodies not listed |
| `uncertain.json` | Derived EPG output | 14,616 bytes, 2026-11-29 16:03 UTC |
| `enrichment/run-diagnostics/*`, `run-diagnostics-settle.json` | Diagnostic projection | Settle cursor 295 bytes, 2026-11-29 23:22 UTC |
| `epg/resolver-continuation-diagnostics.json` | Continuation diagnostics | 10,770 bytes, 2026-11-29 16:03 UTC |
| `events/discovery-report-faults.json` | Discovery fault spool | Absent at HEAD (the writer remains) |
| `epg/discovery-before-canonical.json` and the resolution before-image | Owner maintenance replaces, not authority | Not headed in this pass |
| `letterboxd/imports/<archive>/` candidates, chunk intent/receipt | Archive work (ADR 0170 / 0068), guarded when the key is an admission document | Not enumerated; registry key absent |
| `admin/actions/letterboxd_archive_*`, identity retry, catalog policy receipt | Owner operation records; policy receipt is best-effort after D1 | Not enumerated |
| `enrichment/benchmarks/*` | Owner experiment route | Not enumerated |
| Immutable fingerprint, prediction version, assessment and profile version objects; raw XMLTV and archive blobs | Create-only | `enrichment/films/` listing returned 1,000 keys on one page (the client page size). Not a full census and not treated as mutable authority |
| D1 compatibility mirrors (`programme.json`, `watchlist.json`, `epg/published-generation.json`, `metadata.json`, `admin/owner-reviews.json`, generation copies) | Written by the D1 owners as mirrors | Published generation pointer present, 77 bytes, 2026-11-29 16:03 UTC |

`titles.json` and `people.json` stay blocked while Film/Person is `open`.

## Families absent from the 20 November matrix

| Family | What it is | Disposition already on record |
| --- | --- | --- |
| `enrichment/batch-start/<run>.json` and `batch-start/attempt/<run>.json` | Create-only (`etagDoesNotMatch: '*'`) markers that a deferred prediction start was dispatched and how it ended. The manifest itself is the D1 aux document | 18 keys under the prefix, listing not truncated. [ADR 0193](../../adr/0193-deferred-batch-start-with-server-issued-key.md) already keeps these records in R2. Not a second prediction authority |
| Catalog Enrichment / Producer / Letterboxd `events/items/*` | Create-only delivery of a D1 outbox row into the existing Events journal | Same journal contract as 20 November. D1 remains the run/outcome authority |
| `film-localization-repair/air-664/` | Create-once intent and sequence events for one owner MCP repair. The module says an R2 event is never proof of a D1 effect | Prefix empty. [ADR 0225](../../adr/0225-one-off-localization-repair-checkpoint-in-r2.md) already scopes it. Dormant until a separate GO. Not a standing writer |
| `letterboxd/imports/documents-manifest.json` and chunk document keys | Moved to D1 by ADR 0222; R2 put is behind `guardLegacyWrite` | Both headed keys absent. Marker `d1` |

No other `env.BUCKET.put` / `saveJSON` / `mergeStoredJSON` destination in `src/**/*.js` fell outside the 20 November closure plus the rows above. Operator scripts stay outside the Worker graph and are not production writers by existing in the repository.

## What this pass did not prove

- The Workers deployment id and the byte identity of the serving script. The API token used for D1 cannot read deployments (`403`). The last completed CI/CD on the sampled commit is the deploy workflow named above; that is workflow evidence, not a live version readback.
- A full bucket inventory. Prefixes were bounded. `enrichment/films/` stopped at one 1,000-key page. Unknown keys outside the headed names and the listed prefixes are not claimed absent.
- That historical leftover objects (`sync.json`, the view index, presets, `started/`) are byte-identical to the last D1 checkpoint. Only size, Last-Modified and, for verified-films, the freeze ETag were compared.
- Prediction `writes=held` was not re-diagnosed. It is the same fence the 20 November ledger recorded.

No production write, migration, flag, Task or repair was run.
