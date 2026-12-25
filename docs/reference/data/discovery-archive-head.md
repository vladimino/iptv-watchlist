# Discovery archive head: D1 owns the current pointer

[AIR-870](https://trello.com/c/M6cShAeU) design, [AIR-1059](https://trello.com/c/RuoHAk9M) code, [AIR-1061](https://trello.com/c/8Y0eXUKI) retirement of the R2 pointer arm. This is the technical contract of the one mutable object of the Discovery archive: the pointer to the current manifest. It is the head row in `discovery_authority` (columns of [`0097_discovery_archive_head.sql`](../../../migrations/0097_discovery_archive_head.sql); apply recorded in the [migration registry](../../../migrations/README.md)). The owner cutover and its acceptance are [recorded evidence](../../evidence/discovery/air-1061-archive-head-cutover-and-acceptance-2026-12-25.md). Segments and manifests stay write-once R2 objects; retention does not change. The direction comes from [ADR 0237](../../adr/0237-d1-native-target-architecture.md) (mutable R2 control families are migrated "each by its own design"; R2 payloads are reached "via a D1 pointer") and the [ADR 0034](../../adr/0034-bounded-discovery-ledger.md) amendment of AIR-1057.

`epg/discovery-archive/v1/current.json` is a **tombstone** (`{"manifestId":"retired-d1-head"}`). No Worker code reads or writes it. **It must never be deleted**: code from before the head would read an absent pointer as an empty archive and start a new chain.

## Readers and writers

| Path | Use of the head |
| --- | --- |
| `planDiscoveryLedger` (`src/worker.js`), reached from the seal stage (`stageSealedGeneration`) and both publication paths | The **only writer**. Reads the head row, verifies the manifest it names, and when there are departures writes segments and a manifest, then advances the head by compare-and-swap |
| `POST /api/enrichment/discovery/scan` and `/reconcile` (`src/enrichment.js`) | Existence only: `409` unless the state is `d1` with no manifest (proven empty archive). `held`, `r2` and `d1` with a manifest answer `409` |
| `scripts/discovery-ledger-split.mjs` | Offline plan writer to a private directory; nothing applies it |
| `scripts/r2-snapshot-export.mjs`, `scripts/r2-snapshot-export-archive-head.mjs` | Export the objects of the family; see [snapshot fence](#snapshot-fence) |
| Offline profiles and benchmarks (`scripts/discovery-archive-head-standin.mjs` stands in the head where there is no D1 Discovery domain) | Local fixtures only; never a production path |

No status read, resolver chunk, restore or rollback client reads the pointer. Readers of archive history take `archive.manifestId` from the published active ledger ([runbook](../../runbooks/discovery-ledger.md)).

**Fences of the writer:** step guard, Discovery lease renewal, published generation token unchanged, `sync.json` run and stage (commit), then the conditional update of the head row, which repeats the lease, the published generation and the run inside the statement.

## Handling of bad state

Every archive read of the planner is fail-closed ([AIR-1056](https://trello.com/c/rmkfwM9c)). A failure has `code` `discovery_archive_integrity`, stops the commit before any archive write or publication, and is logged as one `discovery_archive_integrity` line (`runId`, `kind`, `reason`, `segment`). Nothing repairs it automatically.

| State | Behaviour | `reason` |
| --- | --- | --- |
| Head state `r2` or `held` | Fails; `current.json` is not consulted | `head_not_d1` |
| Head row or columns unreadable (including a schema without 0097) | The publication fails with `discovery_unavailable`; nothing falls back to R2 | - |
| State `d1` with no manifest | Proven empty archive, unless the published ledger names a manifest | - |
| Manifest named by the head is missing | Fails | `manifest_missing` |
| Manifest has another `manifestId`, is not JSON, or its `segments` do not match `segmentCount`, their positions, or (object and 64-hex `sha256`) or (`object: null` and no items) | Fails | `manifest_invalid` |
| Segment object named by the manifest is missing | Fails | `segment_missing` |
| Segment bytes differ from the recorded `sha256` | Fails | `segment_corrupt` |
| Segment bytes match but hold no `items` object | Fails | `segment_invalid` |
| Manifest bytes differ from `archive_manifest_sha256` | Fails | `manifest_corrupt` |
| The manifest the published ledger names is provably not the head or its ancestor (also: head empty while one is named) | Fails | `head_behind` |
| A parent manifest is missing in the `alsoArchived` chain walk | As before: every segment is recounted, each verified | - |
| Objects of a failed or raced attempt | Unreferenced, kept, harmless | - |

A commit verifies what it reads or rewrites, not all 64 segments. Before the first write it verifies every segment it is about to rewrite, so each of those is read twice (`verifyMs` and `readMs` of `seal_stage_archive`). The head records the digest of the current manifest only; its ancestors are checked for identity and shape.

The digest is the SHA-256 of the stored bytes: the Worker writer (before and after AIR-917) and the offline split hash exactly the bytes they put.

## Reuse or new schema

No existing D1 column can hold "the current manifest", so **additive schema is necessary**. No new table and no new authority row is needed.

| Candidate | Verdict |
| --- | --- |
| `discovery_authority` existing columns | `programme_run_id` and `generation` describe the ledger and fence many writers; neither names a manifest |
| A `discovery_segment` row used as the head | Rejected: importer-owned rows, counted by status (`segmentRows`) and used by the import resume check |
| `discovery_workflow`, `status`, `checkpoint`, `continuation`, `seal` payload rows | Rejected: each has its own owner and reset lifecycle |
| `published_epg_authority` | Rejected: the archive commits before publication, on purpose |
| **Columns on the `discovery_authority` row** | **Recommended:** reuses the marker, cutover hold and CAS table of the domain |
| A new one-row table | Works, but adds a second Discovery marker to fence and restore for the same owner |

DDL (the numbered file is [`0097_discovery_archive_head.sql`](../../../migrations/0097_discovery_archive_head.sql); [`tests/migration-0097-discovery-archive-head.mjs`](../../../tests/migration-0097-discovery-archive-head.mjs) pins the statements of the design):

- `archive_head_state` `'r2'` (column default), `'held'` or `'d1'`. Only `d1` is served; production has been `d1` since the cutover;
- `archive_manifest_id` (null with state `d1` means a proven empty archive);
- `archive_manifest_sha256`, present exactly when the id is;
- `archive_revision`, starting at 0, `+1` on activation and on every advance.

Writer identity, parent and totals stay in the immutable manifest; they are not copied into D1.

## Contract

- **One authority.** Only state `d1` is served. Every other state refuses every archive commit (`head_not_d1`) and keeps the scan and reconcile guards answering `409`. A D1 read failure never selects R2, and no code path reads `current.json` or treats the archive as empty on a failed or unexpected head.
- **Read.** One row read, then the manifest by id, verified against `archive_manifest_sha256`, then only the needed segments, each verified against the manifest entry. A missing or mismatching object is a typed failure, never an empty segment.
- **Publish a version.** Segments and manifest are written create-only as today, with the R2 `sha256` put option so the store verifies the payload. The manifest is read back and verified. Then one statement moves `archive_manifest_id`, its digest and the revision, conditional on: marker `d1`/`open`, head state `d1`, the expected revision, a live lease of this writer, and the published generation and run read at the start. It runs in one batch with `discovery_cas`.
- **It does not bump `discovery_authority.generation`**, which would fence unrelated decision writes and snapshot reads.
- **Unknown result.** A failed or lost batch response is resolved by reading the row: the new id at expected revision `+1` is success, a refused `CHECK` otherwise is a lost fence, anything else is unknown and the commit stops unpublished. A replay is therefore idempotent.
- **Head behind.** The manifest named by the published active ledger must be the head or its ancestor (bounded parent walk, or the existing full recount only when every object verifies). Otherwise the commit fails closed.
- **Crash windows** stay those of ADR 0034: unreferenced versions, or an advanced head with the previous published generation, which `alsoArchived` reconciliation already covers.
- **Retention and orphans.** Unchanged: no deletion by the Worker. An orphan is a version no retained head chain names.

## History of the cutover

The design steps were: fail-closed reads (AIR-1056), the additive migration 0097 (AIR-1057), head-aware code with an owner operator (AIR-1059, delivered inert), the owner cutover `r2` → `held` → tombstone → `d1` (24 December 2026), and, after acceptance of a natural commit on the D1 head, removal of the R2 pointer arm, the operator `discovery_archive_head_operator` and the installer's `archivePointerAbsent` field (AIR-1061). The operator is removed because every step it wrote starts from `r2` or `held`: from `d1` it had nothing to do, and `release` would have led to a state no writer serves.

## Restore and rollback

- **Code rollback** to a version before AIR-1061 but with the head-aware writer keeps working on the D1 head. A rollback below AIR-1059 reads the tombstone and stops EPG publication loudly (manifest missing); **return the authority first**.
- **Return to R2** (ADR 0034 amendment) is a separate owner-approved operation that restores the pointer from the D1 head before any code rollback: hold, compare-and-swap the tombstone to `{"manifestId": <head>}`, set `r2`, and deploy code that serves the `r2` arm. There is no operator for it; the current code refuses `r2`. No archive object changes.
- **D1 restore** to a point after activation rewinds head, lease and published generation together; newer R2 versions become orphans. A restore to a point before activation, or a new database built from the migrations (column default `r2`), leaves the state `r2` or `held`: every commit fails closed until an owner-approved repair names the newest verified manifest (found by the `parentManifestId` chain and `writer.writtenAt`) and sets `d1`. For a genuinely new installation with no archive, the repair is `d1` with no manifest, after proving `epg/discovery-archive/` holds no archive.

## Snapshot fence

After the cutover `current.json` is a tombstone that never changes, so the R2 snapshot detects an archive change by the D1 head revision (ADR 0034 amendment, point 6). `scripts/r2-snapshot-export.mjs` stays R2-only: it is a `no_go` with `archive_head_unverified` when it downloads the tombstone and no head reader is given. `scripts/r2-snapshot-export-archive-head.mjs` adds the reader (one fixed `SELECT` at the opening and closing of the cut); a changed head is `archive_head_changed`, a `held` head or a head owner that does not match the pointer is `archive_head_not_owned`.

## Offline proof

`node tests/discovery-archive-head-writer.mjs` runs the real planner, seal and guards on the D1 head (CAS, lost response, replay, race, every non-`d1` state, failed read, tombstone untouched); `node tests/discovery-archive-fail-closed.mjs` covers the integrity reasons; `node tests/r2-snapshot-export-archive-head.mjs` covers the snapshot fence. The design-time cutover model is retired; its result is in the [design evidence](../../evidence/discovery/air-870-archive-head-design-2026-12-23.md).
