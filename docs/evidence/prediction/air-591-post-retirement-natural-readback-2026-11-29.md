# AIR-591 post-retirement natural readback and disposition recommendation (29 Nov 2026)

Scope: the scoped post-retirement verification requested on [AIR-591](https://trello.com/c/4QzVYakE) after the retirement deploy, plus an offline disposition recommendation. This is not a repeat of the migration or performance acceptance, not an RCA of [AIR-630](https://trello.com/c/8r7iOhtj), and not a model or prompt assessment. No Task, flag, lease, manual run, D1 write, R2 write, R2 DELETE or credential change.

## Readback

Sources, all read-only: `SELECT` on D1 `iptv`; GET of immutable prediction bodies and of three retained journal objects in R2 bucket `iptv` through the Cloudflare API connector; Worker telemetry with `dry: true`. No object of a retired family was listed or read. Film ids are not recorded.

Pins: retirement deploy 2026-11-29T12:15:00.921Z (coordinator). This read: marker, counts, the three runs, the six interrupted runs and the runner lease at 2026-11-29T18:28:43Z; body and journal GETs and the telemetry window closed at 2026-11-29T18:28:09Z (telemetry `to` equals that instant, `from` equals the deploy).

| Check | Result |
| --- | --- |
| Marker `prediction_aux_authority` | `d1`, generation 2 |
| Stage head | 0 items, 0 bytes, revision 108; `prediction_batch_stage` has 0 rows |
| Outbox | 960 `delivered`, 0 `pending`, 0 `quarantined`, 0 `superseded` |
| Source heads / manifests / pointers | 1136 / 863 / 5927 |

The three scheduled runs that completed `manifest_spent` after the deploy (`6c4ffc00`, `03afc1ad`, `48c65b1d`; tasks `task30`, `task45`, `task15`):

| Check | `6c4ffc00` | `03afc1ad` | `48c65b1d` |
| --- | --- | --- | --- |
| Completed (UTC) | 16:45:09.328Z | 17:04:53.433Z | 17:40:51.559Z |
| Counts created / recalculated / failed | 6 / 4 / 0 | 6 / 4 / 0 | 6 / 4 / 0 |
| Result entries | 10 | 10 | 10 |
| Source head hash and revision match the run document; one matching source revision | yes | yes | yes |
| Manifest row hash and byte count match the run document; one piece row | yes | yes | yes |
| Each result film has a `prediction_pointer` with a 64-character `content_sha256`, a version key, and `updated_at` inside the run window | 10 of 10 | 10 of 10 | 10 of 10 |
| Canonical SHA-256 of the R2 body equals `content_sha256` (30 bodies, 0 errors; plain `JSON.stringify` matched as well) | 10 of 10 | 10 of 10 | 10 of 10 |
| Stop outbox row `delivered`, `event.at` equals `completedAt`, event id and `at` equal `document.event` | yes | yes | yes |
| Journal object id, `at`, created, recalculated and failed equal the outbox and the run; SHA-256 of the canonical stored `event_json` equals `payload_digest` | yes | yes | yes |

`prediction_current` has no row for these result films. The committed forecast this pass checked is `prediction_pointer` plus the immutable body.

Manifest `payload_digest` was not recomputed. The stored piece is one segment (39,146 / 39,746 / 39,613 characters) and the manifest row records the assembled answer (50,079 / 49,918 / 51,362 bytes, `sha256` of `JSON.stringify` of that answer). Reassembling the answer was not done. The stored `manifest_hash` does match the run document.

Telemetry `prediction_aux_` on service `iptv` over the window above: 0 events. That is the available sign of no auxiliary refusal. It is not a trace of R2 calls, so absence of legacy-family access is not proven from logs. No retired key was read by this pass.

### Interrupted, recorded separately

Six runs updated after the deploy are `interrupted` with `lease_expired` (`59cb7b2c`, `e8269f3f`, `fe58a75e`, `e581443a`, `ca54095d`, `9cbbe569`). Each has a manifest row, no outbox row and no held stage item. Not investigated further.

`b91ca04e` is `running`, with a manifest and a source head, no outbox row and no held stage item. The runner lease document names that prefix and `expires_at` is 2026-11-29T18:03:24.783Z, before this read, so the lease was not live at 18:28:43Z. The writer lease is released (`expires_at` 0) and does not name the prefix.

## Disposition recommendation (no action taken)

Frozen scope, from `scripts/prediction-aux-scope.mjs` (`prediction_aux` version 1), the four families only: singletons `enrichment/batch-stage.json` and `enrichment/event-outbox.json`, prefixes `enrichment/sources/`, `enrichment/batch-manifest/`, `enrichment/stop-events/`, `enrichment/start-events/`. The fence keys `enrichment/runner-lease.json` and `enrichment/writer-lease.json` are not part of that set and are not proposed for cleanup.

Last verified inventory cited by the coordinator from AIR-554: 2286 objects, 41322440 bytes, with a digest recorded on that card. This pass did not list the bucket. This session has no `R2_SNAPSHOT_*` credential loaded, so a fresh inventory is blocked on an owner Read GO that loads the existing Object Read credential. No new credential is requested here.

Private trees named by the handoff (`win-before`, `win-now`, `cold-1`, `aux-snapshot`, and the converted trees) were not on this machine. Presence, integrity and retention were not rechecked.

Recommendation, for an owner decision, with nothing deleted or revoked:

- Keep the frozen four-family objects in the bucket. D1 is the serving authority (`d1`, generation 2); the image is the rollback-shaped record the retirement explicitly did not remove. Deleting it is irreversible from the bucket side.
- Keep one verified private copy: the converted tree the import already consumed, retained until the owner has a checksum that matches the AIR-554 digest. The other capture trees are candidates for a later bounded deletion only after that checksum is rechecked on the owner's machine, and only under a separate GO. This pass cannot name an allowlist of files it did not see.
- Do not revoke the temporary Object Read credential in the same decision. [AIR-622](https://trello.com/c/cOVFfEYd) already used scoped R2 listings for its dry run and remains dormant ahead of an import decision; [AIR-621](https://trello.com/c/xTwNtXbc) is the same shape for family (a). Whether either still needs that credential is not proven here. Revocation waits until the owner confirms no open read is queued.

Trade-off: keeping the image and the credential retains a readable copy of retired state and a bucket-scoped read token. Removing either without the inventory and the checksum recheck would drop the only independently checkable copy of the cut.
