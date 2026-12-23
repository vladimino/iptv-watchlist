# Deletion of frozen Personal rows and R2 copies

**Status: both slices were executed on 23 December 2026 ([slice 1](../evidence/d1-migration/air-996-personal-frozen-rows-deletion-2026-12-23.md), [slice 2](../evidence/d1-migration/air-996-personal-fact-records-deletion-2026-12-23.md)); do not run them again.** Nothing further is authorized. The text below is the plan as executed, kept for recovery and history.

Scope is row deletion (`DELETE`) and exact-key object deletion. `DROP TABLE` is **not** possible: the Worker still issues SQL against `ratings_view` and `ratings_document`, and a schema change is a separate numbered migration.

## Preconditions

All must hold at preflight; otherwise stop.

- `personal_stage` A, B and C are `open` with `generation = flip_generation`.
- `ratings_domain_authority` is `d1` / `open`.
- The inventory and both D1 digests equal the pinned values of the approved evidence page.
- `ratings_view` and `ratings_document` have no triggers.

## Slice 1: rows and objects with no effect on Worker behaviour

D1 `ratings_document`, exactly these keys:

- `letterboxd/facts/scans/watchlist.pending.json`
- `letterboxd/facts/scans/diary-identity.json`
- `letterboxd/diary/history.json`
- `letterboxd/diary/state.json`
- `enrichment/removal-rating-lookups.json`
- `letterboxd/ratings/run.json`
- `letterboxd/ratings/orchestration.json`
- `letterboxd/ratings/migration.json`
- `letterboxd/ratings/executor.json`
- `letterboxd/imports/documents-manifest.json`

D1 `ratings_view`: all rows. The Film aggregate and the prediction diagnostics do not select them once the Stage A flip is recorded. An unreadable or held `personal_stage` refuses the request instead of reading this view.

R2, exactly these keys:

- `letterboxd/diary/history.json`
- `letterboxd/diary/state.json`
- `enrichment/removal-rating-lookups.json`
- `letterboxd/facts/links.json`
- `letterboxd/facts/scans/watchlist.json`
- `letterboxd/facts/scans/watchlist.pending.json`

The legacy executor guard (`src/personal-guards.js`) would fail closed without `executor.json`; only the retired external Sync path reaches it.

## Operator tools that lose their input

AIR-1039 removed these scripts: `letterboxd-admission-cutover-production.mjs`, `letterboxd-admission-freeze-audit.mjs`, `letterboxd-frozen-pair-claim.mjs`, `letterboxd-inferred-pair-repair.mjs`, `prediction-alias-census.mjs` and `film-aggregate-activation-preflight-production.mjs`.

Do not run these after the deletion, or first make them refuse. The GO must name this acceptance.

| Script | Lost input | Result without it |
| --- | --- | --- |
| `view-index-d1-export.mjs`, and every script that takes its output through `--view-index-d1` | `ratings_view` | exports every film as unrated and drops the ids that exist only in the view, no error; the consumers accept that file |
| `view-index-membership-parity.mjs` | `ratings_view` | compares against an empty view |
| `letterboxd-claim-cohort-preflight-production.mjs` (module `letterboxd-claim-cohort-preflight.mjs`) | `ratings_view` | its private snapshot has no view rows, so the alias conflict refusals cannot fire and a pair can be reported eligible that is refused today |
| `local-d1.mjs` with a `d1Sql` export taken after the deletion | `ratings_view` | refuses the export: it requires view rows |
| `letterboxd-claim-historical-production.mjs` | `ratings_view` | the before/after view comparison is empty on both sides and proves nothing |
| `letterboxd-inferred-pair-repair.mjs` | `ratings_view` | none in practice: its write is already refused since the Stage A flip |
| `letterboxd-reconcile.mjs` with a snapshot that holds R2 `facts/links.json` | the R2 copy | the inferred pair policy no longer sees a contradiction with a stored link |
| `letterboxd-check-legacy-report.mjs` | `diary-identity.json` | no source document left to export for it |
| `letterboxd-admission-cutover-production.mjs` | `diary-identity.json`, manifest | an absent queue counts as empty, so the `diary_link_intents` and `diary_reservations` blockers clear silently |
| `personal-baseline-*`, `personal-diary-*`, `personal-control-*`, `personal-stage-a-*` (freeze, package, import, catch-up, flip) | diary, queue and control documents | the baseline freeze can record a document as absent; the other steps already refuse or do nothing because the stages are open |
| `snapshot-store.mjs` readers of R2 `diary/history.json` | the R2 copy | no history in a new snapshot |

`ratings-domain-production.mjs` (`run.json`) and `letterboxd-claim-producer-status.mjs` (`diary-identity.json`) read through `src/ratings-d1.js`, which after the flips uses the stage route or refuses and does not read these rows, so they lose nothing. The removal queue fetch of the Events history import already refuses once Stage B is flipped, so it loses nothing; confirm that no open legacy-link obligation needs the queue as evidence.

## Slice 2: the fact records and the two scan and link documents

**Executed on 23 December 2026.** Pins and the coverage check are in the [23 Dec observation](../evidence/d1-migration/air-996-personal-fact-records-preflight-2026-12-23.md).

Scope: every `ratings_document` row of `letterboxd/facts/links.json`, `letterboxd/facts/scans/watchlist.json` and `letterboxd/facts/films/*` (2287 rows, 2285 keys, digest `70a6cabd…`), and the 467 R2 objects under `letterboxd/facts/films/` (listing digest `d2d93756…`).

Accepted with the GO, because after the deletion these live only in the before-image:

- the six Letterboxd-to-TMDB pairs that have no `letterboxd` claim;
- the `watchlist`, `identity` and `inferredPairs` marks of the records, which were not compared with any table.

Tools that lose their input. Do not run them after this slice, or first make them refuse:

- `letterboxd-claim-producer-status.mjs`: its `producerWrites` plans from `links.json` and the record, so every written claim would be reported as `ratings_link_absent`, a false alarm;
- `historical-inferred-runner.mjs`: the retained pairs of the completed historical apply are its source, which is gone for good;
- `letterboxd-admission-freeze-audit.mjs` and `letterboxd-admission-cutover-production.mjs`, which consumes it;
- `letterboxd-claim-cohort-preflight.mjs`, `letterboxd-claim-historical-production.mjs`, `letterboxd-frozen-pair-claim.mjs`, `letterboxd-inferred-pair-repair.mjs`, `letterboxd-reconcile.mjs`, `prediction-alias-census.mjs`, `film-aggregate-activation-preflight-production.mjs`;
- the `personal-baseline-*` and `personal-stage-a-*` freeze and package tools.

### Slice 2 steps

1. Preflight (read only): stages and Ratings open, no trigger on `ratings_document`, both digests equal the pins. The deployed Worker must be built from `fa3fbf7e` or a descendant; never roll back below it. Any drift stops the run and needs a new GO.
2. Before-image: all columns of the 2287 rows and the 467 objects with their HTTP and custom metadata, outside the repository; record the D1 Time Travel bookmark.
3. Baseline: `personal_fact` and `personal_rating_history` counts and the stage and Ratings markers.
4. D1: check the database name and UUID, split the block below with `splitStatements`, stop unless it yields exactly **three** statements, and send them as one `executeRendered` batch.
5. R2: delete the 467 listed keys one by one, each after re-checking its ETag. No prefix or bucket deletion.
6. Do not retry blindly; after an unknown outcome read back first.
7. Readback: no target row or object remains and the baseline is unchanged.

Recovery is the one described under [Recovery](#recovery), under a separate GO.

```sql
INSERT INTO film_person_cas (id,ok) VALUES (1, CASE WHEN (SELECT COUNT(*) FROM personal_stage WHERE stage IN ('A','B','C') AND state='open' AND generation=flip_generation)=3
 AND EXISTS (SELECT 1 FROM ratings_domain_authority WHERE id=1 AND mode='d1' AND cutover='open') THEN 1 ELSE 0 END)
 ON CONFLICT(id) DO UPDATE SET ok=excluded.ok;
INSERT INTO film_person_cas (id,ok) VALUES (1, CASE WHEN (SELECT json_array(COUNT(*),COUNT(DISTINCT key),SUM(part),SUM(length(CAST(body AS BLOB))),SUM(unicode(etag)),SUM(unicode(substr(etag,64))),MIN(etag),MAX(etag))
  FROM ratings_document WHERE key IN ('letterboxd/facts/links.json','letterboxd/facts/scans/watchlist.json') OR key GLOB 'letterboxd/facts/films/*')
 =json_array(2287,2285,3,2678791,158805,160014,'002527c5e2b2f539a61763b2507771fd54d4a23c2f9028e714d650347527d91d','fffe8e4ece41935ff463b7bdd980d4107169d40f577b4acd7803780da6284790') THEN 1 ELSE 0 END)
 ON CONFLICT(id) DO UPDATE SET ok=excluded.ok;
DELETE FROM ratings_document WHERE key IN ('letterboxd/facts/links.json','letterboxd/facts/scans/watchlist.json') OR key GLOB 'letterboxd/facts/films/*';
```

Never in scope: `letterboxd/ratings/raw/*`, `letterboxd/imports/*/raw/*`, `letterboxd/admissions/verified-films.json`, `letterboxd/display-exclusion.json`, `admin/actions/letterboxd_*`, `enrichment/films/*`, and every R2 object not listed above.

## Slice 1 execution

1. Preflight (read only): preconditions, the deployed Worker version, inventory, digests, R2 size and ETag per key. Any drift stops the run and needs a new GO. The deployed version must be built from commit `3235ef0f` or a descendant (after the final Personal retirement, it also removes the fallback to the deleted view); after deletion, never roll back below that code.
2. Before-image: export the exact D1 rows (all columns) and the six R2 objects with their HTTP and custom metadata to a private location outside the repository. Verify that the export reproduces the pinned digests and ETags. Record the D1 Time Travel bookmark.
3. Capture the readback baseline: row count and SHA-256 of `JSON.stringify` of `SELECT key,part,etag FROM ratings_document WHERE key IN ('letterboxd/facts/links.json','letterboxd/facts/scans/watchlist.json') OR key GLOB 'letterboxd/facts/films/*' ORDER BY key,part`, `personal_fact` count, the markers, the count and SHA-256 of the sorted `key,size,etag` listing of R2 `letterboxd/facts/films/*`, and the responses for a named sample (one Film page with rating history, Finds, the footer counts).
4. D1: read the database name and UUID back through the adapter and stop unless they are the pinned `iptv` values of `scripts/published-epg-production.mjs`. Split the block below with `splitStatements` (`scripts/local-d1.mjs`) and stop unless it yields exactly five statements; never split on `;` by hand. Send them as **one** request through `createD1Adapter(...).executeRendered` (`scripts/d1-adapter.mjs`; REST `/query`, `{batch}`, writes are never retried). Do not use `wrangler d1 execute --remote --file`: it goes through the D1 import path, and wrangler warns that the database cannot serve queries while it runs. Rollback of this request shape was [observed on a real scratch D1](../evidence/d1-migration/air-603-d1-rest-batch-atomicity-scratch-2026-11-27.md), and the exact statements were [rehearsed on local workerd D1](../evidence/d1-migration/air-996-personal-frozen-rows-inventory-2026-12-22.md#guard-rehearsal). Neither covers a lost connection, so step 6 applies. A failed guard is a `CHECK` violation that aborts the whole batch. `executeRendered` proves that every statement succeeded but returns no change counts: the guards prove the counts before the deletes (10 documents, 4547 view rows) and step 7 proves absence.

```sql
-- 1. stage markers and Ratings authority
INSERT INTO film_person_cas (id,ok) VALUES (1, CASE WHEN (SELECT COUNT(*) FROM personal_stage WHERE stage IN ('A','B','C') AND state='open' AND generation=flip_generation)=3
 AND EXISTS (SELECT 1 FROM ratings_domain_authority WHERE id=1 AND mode='d1' AND cutover='open') THEN 1 ELSE 0 END)
 ON CONFLICT(id) DO UPDATE SET ok=excluded.ok;
-- 2. the ten documents: same parts, same etags, nothing extra under those keys
INSERT INTO film_person_cas (id,ok) VALUES (1, CASE WHEN (SELECT COUNT(*) FROM ratings_document WHERE key IN (
  'enrichment/removal-rating-lookups.json',
  'letterboxd/diary/history.json',
  'letterboxd/diary/state.json',
  'letterboxd/facts/scans/diary-identity.json',
  'letterboxd/facts/scans/watchlist.pending.json',
  'letterboxd/imports/documents-manifest.json',
  'letterboxd/ratings/executor.json',
  'letterboxd/ratings/migration.json',
  'letterboxd/ratings/orchestration.json',
  'letterboxd/ratings/run.json'))=10
 AND (SELECT COUNT(*) FROM ratings_document WHERE (key,part,etag) IN (VALUES
   ('enrichment/removal-rating-lookups.json',0,'35c7fd0fa26b33deab78251f8fe4483523aa5a6d99b2b4e9ebe77a9b5fca7b8e'),
   ('letterboxd/diary/history.json',0,'77ce1ddd18cb9e1c6cc7dc80ba89ef9154fb395c377cf9830ead2cf30e279f7a'),
   ('letterboxd/diary/state.json',0,'98b08333b71840e2ea448da604b684a8b74160ab4d980d806bc8f3eb0fdc8960'),
   ('letterboxd/facts/scans/diary-identity.json',0,'1a656f1f0a874c92f56f8aa31739036c2e69f1fb10782753b38d9cd7ad81d9d7'),
   ('letterboxd/facts/scans/watchlist.pending.json',0,'ce110b32d7d2c7833ab495e37951b93578d8ee58ebb785e3bcb05ab4dd4fd6c0'),
   ('letterboxd/imports/documents-manifest.json',0,'260529a5d7e10d3eee388d43c3f9d3d9658acd83df2af38f4299db4c3c46d6a4'),
   ('letterboxd/ratings/executor.json',0,'ad1b26e1eb00018c388ab7b1e32f02adcb5a01b30033b26d075412d89851c82c'),
   ('letterboxd/ratings/migration.json',0,'a01f5487a983d5804b55489f6b9d207d197f365275ba3a0dceeadcd3afba915e'),
   ('letterboxd/ratings/orchestration.json',0,'cd298833b915a2e9b0f4b65da95fd1c6534f47a65801e9665c282d27c659e16f'),
   ('letterboxd/ratings/run.json',0,'12a96c7254c2951941ef3d32432024dac26070c963cda2f9f0845da1c68355bd')))=10 THEN 1 ELSE 0 END)
 ON CONFLICT(id) DO UPDATE SET ok=excluded.ok;
-- 3. the view: count and aggregates (not a content digest, offsetting edits pass, so preflight checks the full digest).
--    actual_rating is REAL: keep its expected value with a decimal point.
INSERT INTO film_person_cas (id,ok) VALUES (1, CASE WHEN (SELECT json_array(COUNT(*),MAX(updated_at),SUM(length(alias_id)),SUM(length(fact_key)),
  SUM(COALESCE(watched,-1)),SUM(COALESCE(watchlist,-1)),SUM(COALESCE(actual_rating,-1)),SUM(rating_known))
  FROM ratings_view)=json_array(4547,'2026-12-19T21:31:47.583Z',31779,45281,3359,-2911,14384.0,3937) THEN 1 ELSE 0 END)
 ON CONFLICT(id) DO UPDATE SET ok=excluded.ok;
DELETE FROM ratings_document WHERE key IN (
  'enrichment/removal-rating-lookups.json',
  'letterboxd/diary/history.json',
  'letterboxd/diary/state.json',
  'letterboxd/facts/scans/diary-identity.json',
  'letterboxd/facts/scans/watchlist.pending.json',
  'letterboxd/imports/documents-manifest.json',
  'letterboxd/ratings/executor.json',
  'letterboxd/ratings/migration.json',
  'letterboxd/ratings/orchestration.json',
  'letterboxd/ratings/run.json');
DELETE FROM ratings_view;
```

5. R2: delete the exact keys one by one after re-checking each ETag. No prefix or bucket deletion.
6. Do not retry blindly. After an unknown outcome, read back first.
7. Independent readback: target rows and objects are absent and the step 3 baseline is unchanged. The retained documents must match exactly. A difference in `personal_fact`, footer counts or Finds is acceptable only if a recorded natural Sync or owner edit in that window explains it; otherwise stop and report.

The pinned values above belong to one observation. If any has moved, re-pin them in a reviewed change before asking for a GO.

## Recovery

Restore the exported rows with `INSERT` and the objects with `PUT` under the same keys, under a separate GO. D1 Time Travel restores the whole database and would discard later writes, so it is a last resort, and only within the plan's retention window of 30 days. A code revert restores nothing.
