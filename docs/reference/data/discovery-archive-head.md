# Discovery archive head: D1 ownership of the current pointer (implemented, inert until the cutover)

[AIR-870](https://trello.com/c/M6cShAeU) design, [AIR-1059](https://trello.com/c/RuoHAk9M) code. This is the technical contract for moving the one mutable object of the Discovery archive, `epg/discovery-archive/v1/current.json`, to D1. The columns are numbered 0097 ([AIR-1057](https://trello.com/c/TThdTDQ7), [`0097_discovery_archive_head.sql`](../../../migrations/0097_discovery_archive_head.sql); its apply is recorded in the [migration registry](../../../migrations/README.md)). The Worker writer, the two `409` guards, the owner operator and the snapshot fence select by `archive_head_state`. **The state is changed only by the owner cutover; until then (`r2`, or absent columns) the R2 object is the authority and the [ADR 0034](../../adr/0034-bounded-discovery-ledger.md) protocol applies unchanged.** Read the present state live (`discovery_archive_head_operator`, `status`). Segments and manifests stay write-once R2 objects; retention does not change. The direction comes from [ADR 0237](../../adr/0237-d1-native-target-architecture.md) (mutable R2 control families are migrated "each by its own design"; R2 payloads are reached "via a D1 pointer").

## Current readers and writers (main at `280fb224`)

The table and the fences below describe the `r2` arm, before the cutover.

| Path | Use of the pointer |
| --- | --- |
| `planDiscoveryLedger` (`src/worker.js`), reached from the seal stage (`stageSealedGeneration`) and both publication paths | The **only Worker writer** and the only reader of its value: `GET` for `{manifestId}` and the etag, then, only when there are departures, segments, manifest, full fence and `PUT` with `etagMatches` (or `etagDoesNotMatch: '*'` for the first) |
| `POST /api/enrichment/discovery/scan` and `/reconcile` (`src/enrichment.js`) | Existence only: a present pointer answers `409`. With the head in D1: `held`, or `d1` with a manifest, answers `409`; `d1` with no manifest (proven empty archive) does not |
| `scripts/discovery-ledger-install.mjs` | Offline, read-only since AIR-537: `HEAD`, reports `archivePointerAbsent` |
| `scripts/discovery-ledger-split.mjs` | Offline plan writer to a private directory (`create` of the pointer in the plan); nothing applies it |
| `scripts/r2-snapshot-export.mjs` | Exports the object with its family; no live write |
| Offline profiles and benchmarks (`epg-commit-memory-profile`, `epg-path-a-*`, `discovery-archive-window-benchmark`) | Local fixtures only |

No status read, resolver chunk, restore or rollback client reads the pointer. Readers of archive history take `archive.manifestId` from the published active ledger, never `current.json` ([runbook](../../runbooks/discovery-ledger.md)).

**Fences of the current writer:** step guard, Discovery lease renewal, published generation token unchanged, `sync.json` run and stage (commit), then the etag compare-and-swap. The first four are reads before the put, so they are not atomic with it.

**Current handling of bad state.**

Every archive read of the planner is fail-closed ([AIR-1056](https://trello.com/c/rmkfwM9c)). A failure has `code` `discovery_archive_integrity`, stops the commit before any archive write or publication, and is logged as one `discovery_archive_integrity` line (`runId`, `kind`, `reason`, `segment`). Nothing repairs it automatically.

| State | Behaviour | `reason` |
| --- | --- | --- |
| Pointer object absent | Empty archive | - |
| Pointer present without a non-empty string `manifestId`, or not JSON | Fails | `pointer_unreadable` |
| Manifest named by the pointer is missing | Fails | `manifest_missing` |
| Manifest has another `manifestId`, is not JSON, or its `segments` do not match `segmentCount`, their positions, or (object and 64-hex `sha256`) or (`object: null` and no items) | Fails | `manifest_invalid` |
| Segment object named by the manifest is missing | Fails | `segment_missing` |
| Segment bytes differ from the recorded `sha256` | Fails | `segment_corrupt` |
| Segment bytes match but hold no `items` object | Fails | `segment_invalid` |
| Head `d1`: manifest bytes differ from `archive_manifest_sha256` | Fails | `manifest_corrupt` |
| Head `d1`: the manifest the published ledger names is provably not the head or its ancestor (also: head empty while one is named) | Fails | `head_behind` |
| A parent manifest is missing in the `alsoArchived` chain walk | As before: every segment is recounted, each verified | - |
| Objects of a failed or raced attempt | Unreferenced, kept, harmless | - |

A commit verifies what it reads or rewrites, not all 64 segments. Before the first write it verifies every segment it is about to rewrite, so each of those is read twice (`verifyMs` and `readMs` of `seal_stage_archive`). On the `r2` arm no digest of a manifest is recorded, so a manifest is checked for identity and shape only; the D1 head records the digest of the current one.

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

DDL (the numbered file is [`0097_discovery_archive_head.sql`](../../../migrations/0097_discovery_archive_head.sql); [the offline reference model](../../../tests/support/discovery-archive-head.mjs) holds the same statements as `PROPOSED_DDL`):

- `archive_head_state` `'r2'` (default), `'held'` or `'d1'`;
- `archive_manifest_id` (null with state `d1` means a proven empty archive);
- `archive_manifest_sha256`, present exactly when the id is;
- `archive_revision`, starting at 0, `+1` on activation and on every advance.

Writer identity, parent and totals stay in the immutable manifest; they are not copied into D1.

## Contract after cutover

- **One authority.** State `d1` means D1 is read and written and `current.json` is neither. State `r2` means the reverse. `held` refuses every archive commit. A D1 read failure never selects R2. Only proven absence of the columns (schema not applied) selects the R2 arm, and after cutover that arm fails closed on the tombstone.
- **Read.** One row read, then the manifest by id, verified against `archive_manifest_sha256`, then only the needed segments, each verified against the manifest entry. A missing or mismatching object is a typed failure, never an empty segment.
- **Publish a version.** Segments and manifest are written create-only as today, with the R2 `sha256` put option so the store verifies the payload. The manifest is read back and verified. Then one statement moves `archive_manifest_id`, its digest and the revision, conditional on: marker `d1`/`open`, head state `d1`, the expected revision, a live lease of this writer, and the published generation and run read at the start. It runs in one batch with `discovery_cas`.
- **It does not bump `discovery_authority.generation`**, which would fence unrelated decision writes and snapshot reads.
- **Unknown result.** A failed or lost batch response is resolved by reading the row: the new id at expected revision `+1` is success, a refused `CHECK` otherwise is a lost fence, anything else is unknown and the commit stops unpublished. A replay is therefore idempotent.
- **Head behind.** The manifest named by the published active ledger must be the head or its ancestor (bounded parent walk, or the existing full recount only when every object verifies). Otherwise the commit fails closed.
- **Crash windows** stay those of ADR 0034: unreferenced versions, or an advanced head with the previous published generation, which `alsoArchived` reconciliation already covers.
- **Retention and orphans.** Unchanged: no deletion by the Worker. An orphan is a version no retained head chain names.

## Migration of readers and writers, and old-writer exclusion

| Step | Change | Gate |
| --- | --- | --- |
| 0 (independent) | Fail closed on a missing or mismatching segment and on a pointer without `manifestId` (implemented, AIR-1056) | Ordinary reviewed delivery; changes behaviour |
| 1 | Numbered additive migration for the four columns, with schema preflight and window references | [Global schema delivery](../../process/agent-workflow.md#global-d1-schema-delivery-from-migration-0068); exact owner GO for the apply |
| 2 | Head-aware code (implemented, AIR-1059): `planDiscoveryLedger` and the two `409` guards select by `archive_head_state`; ships with state `r2`, so behaviour is unchanged | Ordinary reviewed delivery, inert |
| 3 | Owner operator for the cutover below, with a dry run (implemented, AIR-1059: MCP tool `discovery_archive_head_operator`) | Delivery inert; execution needs its own owner GO |
| 4 | Remove the R2 pointer arm and the retired dry-run field | After acceptance of one natural commit with departures on the D1 head |

**Cutover** (resumable; between any two steps every writer fails closed):

1. Step 2 is the deployed version, no EPG seal is running (`discovery_seal` idle or done, sync not in `epg` or `seal`).
2. `r2` to `held`: read the pointer, verify the manifest and all its segments, record id and digest in D1.
3. Compare-and-swap `current.json` to `{"manifestId":"retired-d1-head"}`. If an old writer moved the pointer first, release back to `r2` and repeat.
4. `held` to `d1` after the tombstone is read back.

**Operator.** `discovery_archive_head_operator` (owner-only MCP tool on `/mcp/ops`, [runbook](../../runbooks/discovery-ledger.md#archive-head-cutover)) performs one of these steps per `apply`, pinned to the state, revision and pointer a `dry_run` returned. `release` returns `held` to `r2` before the tombstone exists. The quiet-publication precondition is checked before step 2 only: from `held` on every writer fails closed, and a commit that did so must not block the next step. No operator returns the authority from `d1` to R2 (see below).

The tombstone excludes old writers **by data**, with no new mechanism. Code without the head reads a manifest id that does not exist and stops before any archive write or publication; scan and reconcile still answer `409`; a writer already past its read loses its compare-and-swap. The offline fixture runs the real current code against the tombstone to show this. **`current.json` must never be deleted afterwards:** an absent pointer would let old code start a new chain.

## Restore and rollback

- **Code rollback** below step 2 after cutover stops EPG publication loudly (manifest missing). Return the authority first.
- **Return to R2** (owner-gated): hold, compare-and-swap the tombstone to `{"manifestId": <head>}`, set `r2`. No archive object changes.
- **D1 restore** to a point after activation rewinds head, lease and published generation together; newer R2 versions become orphans. To a point before activation, state is `r2` or `held` against the tombstone and every commit fails closed until an owner-approved repair names the newest verified manifest (found by the `parentManifestId` chain and `writer.writtenAt`).

## Snapshot fence

After the cutover `current.json` is a tombstone that never changes, so the R2 snapshot detects an archive change by the D1 head revision (ADR 0034 amendment, point 6). `scripts/r2-snapshot-export.mjs` stays R2-only: it is a `no_go` with `archive_head_unverified` when it downloads the tombstone and no head reader is given. `scripts/r2-snapshot-export-archive-head.mjs` adds the reader (one fixed `SELECT` at the opening and closing of the cut); a changed head is `archive_head_changed`, a `held` head or a head owner that does not match the pointer is `archive_head_not_owned`. Before the cutover the exporter behaves as before.

## Offline proof

`node tests/discovery-archive-head-writer.mjs` runs the real planner, seal, guards and operator against the states (parity of `r2` with absent columns, cutover, CAS, lost response, replay, race, `held`, old-writer exclusion); `node tests/r2-snapshot-export-archive-head.mjs` covers the snapshot fence.


`node tests/discovery-archive-head-contract.mjs`: archive objects made by the real bounded writer, a SQLite copy of the numbered chain with the proposed columns, baseline refusal on missing, corrupt and torn input, interrupted and raced cutover, parity, CAS refusals, lost response, replay, race and old-writer exclusion. It does not measure D1 or R2 latency or the CPU cost of digest verification.
