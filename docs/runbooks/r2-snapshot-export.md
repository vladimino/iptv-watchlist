# Production R2 snapshot export (read-only, owner approval required)

`scripts/r2-snapshot-export.mjs` takes a local snapshot of the production bucket `iptv` through the S3-compatible API with a **read-only** credential and writes the manifest shape the migration tooling verifies. Running it against production is a separately approved operation: this page is the procedure, not the permission. The decision it implements is [ADR-0019](../adr/0019-live-d1-backfill-boundaries.md); the manifest it produces is described in the [D1 contract](../reference/data/d1-schema.md#production-baseline-manifest).

## What the command never does

- It sends `GET` and `HEAD` only. The client refuses to build any other request, so it cannot write, delete or change bucket settings even with a broader credential.
- It reads the credential from the local environment only (`R2_SNAPSHOT_ACCOUNT_ID`, `R2_SNAPSHOT_ACCESS_KEY_ID`, `R2_SNAPSHOT_SECRET_ACCESS_KEY`, optional `R2_SNAPSHOT_BUCKET`, default `iptv`). No file in the repository holds it, no report or manifest records it, and the Worker, its Access configuration and the Scheduled Tasks are not touched.
- It writes only inside the output directory, which must be an absolute path outside the Git repository. Object bodies, the manifest, listing pages and reports stay there and are never committed, uploaded or logged.
- It does not infer changes from timestamps and does not call two equal listings a snapshot. The proof is the one below, or an explicit NO-GO.

This **full fenced export** is the right tool for a migration/backfill baseline whose every object must agree across a single cut. It is **not** a required preflight for creating one previously absent, independently reversible R2 key or for checking one existing record. Use the [risk-proportional classification](../process/agent-workflow.md#risk-proportional-operational-safeguards) and that operation's target-specific runbook instead. None of the fence and integrity requirements **inside an actual full export** are relaxed.

## The consistency proof

**Discovery archive.** Manifest and segment versions are write-once, so the listing proof covers them as ordinary objects, and before the archive head cutover a change of `current.json` is an inventory change. After the cutover `current.json` is a tombstone and the fence follows the D1 head revision ([Discovery archive head](../reference/data/discovery-archive-head.md#snapshot-fence)): take the snapshot with `D1_DATABASE_ID=… node scripts/r2-snapshot-export-archive-head.mjs --output /absolute/private/snapshot` (also needs `D1_BACKFILL_ACCOUNT_ID` and `D1_BACKFILL_API_TOKEN`; one read-only `SELECT`). The plain command then answers `no_go` with `archive_head_unverified`.

1. **Opening listing.** A complete paged `ListObjectsV2` inventory, checkpointed page by page so an interrupted run resumes from the last durable cursor.
2. **Conditional reads of the listed version.** Every request sends a signed `Accept-Encoding: identity`, so the response carries the stored bytes, the strong ETag and the `Content-Length`; without it Cloudflare compresses JSON on the fly, weakens the ETag and every `If-Match` fails with `412`. A content-encoded response or a weak ETag is refused as a `protocol` error (exit 1), never hashed. For every key: `HeadObject` with `If-Match` on the listed ETag, `GetObject` with the same `If-Match` whose response ETag and length must equal the listing, a raw SHA-256 of the streamed bytes, then `HeadObject` with `If-Match` again. A `412`, a missing key or a differing ETag is `source_changed`: the attempt is NO-GO.
3. **Closing listing.** A fresh complete inventory compared key by key with the opening one. Any `added_after`, `metadata_changed` or `missing_after` key is `inventory_changed`; a deletion is also `deletion_observed`, because the Worker never deletes an object.
4. **Fence.** After the closing listing has finished, `HeadObject` on `epg/resolver-lease.json`, `enrichment/writer-lease.json`, `enrichment/runner-lease.json`, `epg/published-generation.json`, `sync.json`, `epg/resolver-continuation.json` and `enrichment/profile/current.json`. Each must carry the ETag the opening listing saw (or be absent at both ends). Otherwise `fence_changed`.
5. **Baseline identity.** From the downloaded bytes only: the published `programmeRunId`, `sync.json` `updatedAt`, the continuation `at` and `hopId`, and the latest enrichment run id. They label the cut; they are not a change log.

The manifest status is `consistent_fenced` only when steps 2 to 4 all hold. Any other outcome is `no_go` with its reasons listed, the manifest (when one was written) says so, and the exit code is 3. A NO-GO discards the opening listing so the next attempt lists afresh; object checkpoints whose listed version is unchanged are re-verified and reused, so a retry transfers only what changed.

Transient failures (`429`, `5xx`, a dropped connection) are retried a bounded number of times with backoff; a failure past the bound ends the run as `incomplete` without a manifest. A `401`/`403` is an authorization failure and is not retried.

## Procedure (one approval per explicitly bounded export)

The approval covers the listed read-only planning, export and manifest-verification steps for that export, including an ordinary safe resume after a transient read failure, when the bucket, credential scope and output manifest identity remain unchanged. A new bucket, expanded credential, materially different scope or additional production operation requires a new approval. This does not authorize copying snapshot contents into production.

1. **Plan without a credential.** `node scripts/r2-snapshot-export.mjs --plan --output /absolute/private/snapshot` prints the endpoint, bucket, fence keys, the requests an approved run would make and the exit codes. It reads no secret and sends nothing. This is the dry-run for a review.
2. **Rehearse against the fake bucket.** `node tests/r2-snapshot-export.mjs` runs the exporter against a local S3-compatible server: concurrent writer, changed and deleted keys, ETag drift, fence and lease changes, bounded retries, resume and aggregate verification. It needs no credential and no network.
3. **Obtain the approved credential.** The owner creates a read-only, bucket-scoped R2 API token under its own approval, verifies its scope, and places it in the shell environment of the machine that runs the export. Nothing is written to the repository.
4. **Export.** `node scripts/r2-snapshot-export.mjs --output /absolute/private/snapshot`. Exit 0 is a fenced consistent cut; exit 3 is a NO-GO to read in `report.json`; exit 1 is a failed run; exit 2 is a usage or configuration error.
   `--concurrency N` (1 to 16, default 1) verifies N objects at once. Each object still gets its own conditional `HEAD`, `GET` and `HEAD`, and the listings, fence and manifest are unchanged, so the proof is the same; only the waiting overlaps. Use it when the bucket has a periodic writer and a sequential pass cannot fit between its writes: on 28 October 2026 ([AIR-222](https://trello.com/c/9Y4G9DG6)) the hourly Task wrote from about :17 to :50 of every hour, a sequential pass over 8,600 objects took about 70 minutes through the agent proxy, and three attempts were `source_changed`. The first failure stops new work; objects already in flight finish their read-only requests.
   Behind an HTTPS proxy (for example a cloud container that sets `HTTPS_PROXY`), start Node with `NODE_USE_ENV_PROXY=1`. Without it Node's built-in `fetch` ignores the proxy and the run fails as `network` before the first request reaches R2. A machine with direct access needs no setting.
5. **Verify independently.** `node scripts/r2-snapshot-export.mjs --output /absolute/private/snapshot --verify` re-reads every stored object against the manifest, recomputes the aggregate SHA-256 and re-checks the source identity, status and fence record. Exit 3 means the manifest itself records a NO-GO.
6. **On NO-GO.** Do not import. Re-run during a quieter interval; the opening listing is taken again and unchanged objects are reused. If the proof cannot be produced within a reasonable number of attempts, the alternative is a short, separately approved freeze of the Scheduled Tasks for the export window; this page does not grant it.
7. **Predictions auxiliary state (historical, non-executable).** The auxiliary cutover is done and its R2 code is retired ([AIR-591](https://trello.com/c/4QzVYakE)); the importer and converter remain only as offline verification tools, and the importer's printed SQL is not to be applied (it requires a `closed` marker at a given generation, a state that no longer exists). The importer does not read this directory directly. `node scripts/prediction-aux-export-convert.mjs /absolute/private/snapshot /absolute/private/aux-converted` converts a `consistent_fenced` snapshot into the key-mirrored tree it reads ([runbook](prediction-aux-state-cutover.md#getting-the-importer-input-from-the-production-snapshot)).
8. **Afterwards.** The owner revokes or keeps the credential as decided; the snapshot directory stays private. The [retired backfill executor](d1-backfill.md) consumed the manifest and refused one whose status is not `consistent_fenced`.

## Scoped cut for the Predictions auxiliary state (`--scope prediction-aux`)

The default export is the whole bucket and its consistency proof fails when **any** object of the bucket changes. For the Predictions auxiliary cutover ([ADR 0200](../adr/0200-prediction-aux-scoped-export-proof.md), AIR-554) the owner may select a narrower, explicit mode:

```bash
node scripts/r2-snapshot-export.mjs --plan --output /absolute/private/aux-snapshot --scope prediction-aux
node scripts/r2-snapshot-export.mjs --output /absolute/private/aux-snapshot --scope prediction-aux --concurrency 4
node scripts/r2-snapshot-export.mjs --output /absolute/private/aux-snapshot --verify --scope prediction-aux
```

It lists only the scope prefixes, takes a `HEAD` of the two exact keys, reads only objects of the scope and the two lease keys of its fence, and writes the scope into the manifest. The scope, the proof and what it does not claim are described in the [cutover run sheet](prediction-aux-cutover-run-sheet.md#scope-contract-of-the-scoped-export-implemented-offline-adr-0200-used-only-if-the-owner-selects-it-at-p4); the same procedure, credential rules, approvals and NO-GO handling apply, and an output directory is never shared between the two modes. `--verify` reads the scope from the manifest and refuses a `--scope` that differs. The converter accepts both kinds of snapshot. The scoped mode is kept as snapshot tooling (for example for a separately approved frozen R2 image of the retired families); the cutover operator that required two matching captures of a flip was removed by [AIR-591](https://trello.com/c/4QzVYakE).

## Rollback

The command changes nothing outside its output directory. Deleting that directory removes the snapshot; deleting `scripts/r2-snapshot-export.mjs`, `tests/r2-snapshot-export.mjs` and this page removes the tool. Revoking the credential is the owner's Cloudflare action.
