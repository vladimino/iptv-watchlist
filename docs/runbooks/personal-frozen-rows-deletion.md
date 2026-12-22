# Deletion of frozen Personal rows and R2 copies

**Status: plan only. Nothing here is authorized.** Running any step that deletes needs an exact Product Owner GO that names this plan, the slice and the pinned digests. A deploy or a merge of this page is not a GO.

Scope is row deletion (`DELETE`) and exact-key object deletion. `DROP TABLE` is **not** possible: the Worker still issues SQL against `ratings_view` and `ratings_document`, and a schema change is a separate numbered migration.

## Preconditions

All must hold at preflight; otherwise stop.

- `personal_stage` A, B and C are `open` with `generation = flip_generation`.
- `ratings_domain_authority` is `d1` / `open`.
- The inventory and both D1 digests equal the pinned values of the approved evidence page.
- `ratings_view` and `ratings_document` have no triggers.

## Slice 1: rows and objects with no Worker reader

D1 `ratings_document`, exactly these keys:

- `letterboxd/facts/scans/watchlist.json`
- `letterboxd/facts/scans/watchlist.pending.json`
- `letterboxd/facts/scans/diary-identity.json`
- `letterboxd/diary/history.json`
- `letterboxd/diary/state.json`
- `enrichment/removal-rating-lookups.json` (see the holdpoint below)
- `letterboxd/ratings/run.json`
- `letterboxd/ratings/orchestration.json`
- `letterboxd/ratings/migration.json`
- `letterboxd/ratings/executor.json`
- `letterboxd/imports/documents-manifest.json`

D1 `ratings_view`: all rows. The Film aggregate still selects them, but takes Personal facts from the Stage A rows; only its internal comparison token changes. A deletion during a merge or split request can fail that request once, so run while none is in progress.

R2, exactly these keys:

- `letterboxd/diary/history.json`
- `letterboxd/diary/state.json`
- `enrichment/removal-rating-lookups.json`
- `letterboxd/facts/links.json`
- `letterboxd/facts/scans/watchlist.json`
- `letterboxd/facts/scans/watchlist.pending.json`

**Holdpoint:** `scripts/events-history-import-production.mjs` (`fetch-removal-queue`) reads the D1 removal queue document. Delete it only after confirming that the Events history import is finished.

## Excluded until the readers are retired

| Data | Live reader | Effect of deleting today |
| --- | --- | --- |
| D1 `letterboxd/facts/links.json` | `linkFilm`, `linkTmdbOnly`, `linksObservation`, Film aggregate, Film history, archive preview | an existing alias stops being a no-op and the write fails with `write_contention`; history and coverage degrade |
| D1 `letterboxd/facts/films/*` | Film aggregate, Film history, `linksObservation` | history loses rating events; coverage becomes `ratings_evidence_unavailable` |
| R2 `letterboxd/facts/films/*` | `GET /api/enrichment/quality` lists and reads the prefix | quality statistics become empty |

Retiring these readers needs code, review and deploy first. History events must be preserved from relational facts or retained on purpose; do not delete to make a reader go quiet.

Never in scope: `letterboxd/ratings/raw/*`, `letterboxd/imports/*/raw/*`, `letterboxd/admissions/verified-films.json`, `letterboxd/display-exclusion.json`, `admin/actions/letterboxd_*`, `enrichment/films/*`, and every R2 object not listed above.

## Execution

1. Preflight (read only): preconditions, inventory, digests, R2 size and etag per key. Any drift stops the run and needs a new GO.
2. Before-image: export the exact D1 rows (all columns) and the six R2 objects to a private location outside the repository. Verify that the export reproduces the pinned digests and etags. Record the D1 Time Travel bookmark.
3. D1: one batch. Delete `ratings_document` by the exact key list and `ratings_view` without a key pattern. Expected changes: the pinned row counts.
4. R2: delete the exact keys one by one. No prefix or bucket deletion.
5. Do not retry blindly. After an unknown outcome, read back first.
6. Independent readback: target rows and objects are absent; `links.json` and `facts/films/*` counts, `personal_fact` counts, `personal_stage` and `ratings_domain_authority` are unchanged; history and Film pages answer as before.

## Recovery

Restore the exported rows with `INSERT` and the objects with `PUT` under the same keys, under a separate GO. D1 Time Travel restores the whole database and would discard later writes, so it is a last resort. A code revert restores nothing.
