# Person search index: schema apply, backfill and readiness marker (AIR-982, not a GO)

Status: **operator runbook for GO-gated steps; nothing on this page is authorized or executed by merging the code.** Steps 2 to 5 run through the owner-only MCP tool `person_search_index_operator` (`src/person-search-index-operator.js`) on the S3 planner (`src/person-search-index-reconciler.js`). The tool is inert: no route, Workflow, Scheduled Task or cron reaches either module, and nothing happens without a call. Every step that reads or writes production needs an operation-specific owner GO ([ADR 0270](../adr/0270-canonical-person-search-detail-and-owner-editor-in-admin.md) decision 9). Evidence: [planner (S3)](../evidence/d1-migration/person-search-index-s3-reconciler-2026-12-22.md), [operator](../evidence/d1-migration/person-search-index-operator-2026-12-22.md).

## The operator

Who can call it: whoever passes the owner-only `IPTV MCP` Access application and the Worker's own JWT check on `/mcp` (the owner, or an agent on the owner's IPTV connector under an explicit GO). Answers carry counts, a cursor (`next`) and pins, never a name or a term. The cursor is a base64url-encoded Person id: not readable at a glance, but not encrypted, and a Person id can spell a name.

| `mode` | Arguments | Writes |
| --- | --- | --- |
| `status` (default) | none | none |
| `dry_run` | `after`, `limit` (1 to 50, default 50), `pages` (1 to 20, default 1) | none |
| `apply` | the same, plus `confirmGo: true`, `requestId` (8 to 64 of `A-Za-z0-9_-`; a log correlation id only, not an idempotency key or a receipt), `expectedAuthorityGeneration`, `expectedSchemaVersion`, optional `acceptOverReference` | derived index rows |
| `parity` | `passId` (absent: start a pass), `limit`, `pages` | only the pass checkpoint, private R2 `person-search-backfill/air-982/<passId>.json` |
| `open_marker` | `passId`, `confirmGo: true`, `requestId`, both `expected*` pins | the readiness marker |

A mode refuses an argument it does not use (`argument_not_used_by_mode`). Absent tables answer `index_schema_absent`, a partial family `index_schema_inconsistent`; `apply` and `open_marker` also require Person authority `canonical`, the Film/Person gate `open` (`film_person_held`, `film_person_not_open`; asserted again inside each batch) and unmoved pins, and refuse with `writes: 0`. A failed batch or read answers a failure class only (`fence`, `constraint`, `overloaded`, `transport`, `unknown`) and the batch index, never the database text.

**No intent, receipt or pre-image.** ADR 0270 decision 3 asked the reconciler for its own intent, receipt, readback and recovery with a pre-image. The operator keeps the readback and plans again from the authority; the owner accepted the absence of the rest on 2026-12-22 (the dated amendment note in decision 3), because the index is fully rebuildable.

## What the planner does (read only)

`planPersonSearchBackfillPage(db, {after, limit, withStatements})` examines at most `limit` Persons (default 20, maximum 50, a fixed 12 queries whatever the size) strictly after the cursor `after`, in `person.id` order. For each Person it rebuilds the expected unit from the **authority** (the S7 `person_record*` membership and name rows, never a legacy cache and never the stored index) and compares it as a whole with the stored term and sort rows:

| Verdict | Meaning | Planned action |
| --- | --- | --- |
| `exact` | stored unit equals the expected unit | none |
| `missing` | Person with members, no stored row | `build` (the S2 unit replace, behind the S2 input fence) |
| `stale` | Person with members, stored unit differs (missing, extra or changed rows, or the sort row) | `repair` (same statements) |
| `extra` | Person **without** members (retired merge source, redirect source) that still holds rows | `delete` the unit; such a Person must never be a result |
| `retired` | Person without members and without rows | none (correct) |
| `unavailable` | unit unplannable (typed code, listed, never skipped silently) | none; blocks the gate |

Actions are packed in id order into batches of at most 950 statements and 1 000 000 bytes (repository references, not provider limits), a unit never split; a unit alone above them is a batch flagged `overReference` for the owner to see (the provider limits, 100 bound parameters, 100 000 SQL bytes, 2 000 000 bytes per string or row, hold for every unit, see the S1/S2 evidence). `planPersonSearchStrayPage` is the second dimension: index rows whose Person row no longer exists. `aggregatePersonSearchParity` and `evaluatePersonSearchActivationGate` judge a whole pass. The planner never writes a unit, **never writes `person_search_state`** and opens no transaction.

## Preconditions common to every step

* No Workflow instance started on code older than `6020c076` (the S2 writer seam) is still running: such an instance writes names without maintaining units. Check the running instances before the apply and before step 5.
* ADR 0270 Accepted; S1 (builder, staged schema), S2 (writers keep every touched Person's unit exact in their own fenced batch) and S4 (reader) merged. Writers maintain units from the moment the tables exist, with the marker still `closed`, so a backfill never races a writer that skips the index.
* The owner assigned the migration number and the Controller delivered the numbered file (the staged `migrations/staged/person-search-index.sql` plus the `schema_contract` guard). A deploy does not apply it.
* Read the live state on the day (roadmap, GitHub, authorized read-only observation), not this page.

## Step 1: schema apply (owner GO: apply the numbered migration)

Precondition readback: `personSearchIndexSchemaState` is `absent` (one `pragma_table_info` probe per table; a partial state is a stop). Apply the numbered file. Readbacks: the three tables and both indexes exist with the staged columns (`present`); `person_search_term` and `person_search_sort` hold 0 rows; `person_search_state` holds exactly one row `(1, 'closed')`; `schema_contract` shows the new version. From now on writers maintain units for the Persons they touch. Rollback: the tables are a derived, droppable projection (drop the three tables and both indexes); writers return to their byte-for-byte legacy path and the reader answers `person_search_index_unbuilt`.

## Step 2: dry run (owner GO: authorized read-only production read)

1. `{"mode":"status"}`. Expect `schemaState: "present"`, `marker: "closed"`, `authorityMode: "canonical"`; record `expect`.
2. `{"mode":"dry_run","limit":50,"pages":20}`, then the same with `"after":"<next>"` until `reachedEnd: true`.

Record the sums of `counts` (`examined`, `exact`, `missing`, `stale`, `extra`, `retired`, `unavailable`, `indexedPartial`, `missingRows`, `extraRows`, `overReferenceBatches`, `d1Queries`), `batches` and `unavailableByCode`. **Stop** on `unavailable > 0`, `overReferenceBatches > 0` not accepted by the owner, or a schema or authority refusal. `pinsStable: false` in a dry run is information: writers were active during the call, which step 4 does not tolerate.

## Step 3: backfill apply (owner GO: run the backfill, per bounded campaign)

`{"mode":"apply","confirmGo":true,"requestId":"<new id per call>","expectedAuthorityGeneration":<n>,"expectedSchemaVersion":<v>,"limit":50,"pages":20}`, then the same with `"after":"<next>"` until `reachedEnd: true`. Add `"acceptOverReference":true` only after the owner accepted the over-reference batches of step 2. A small first call (`"pages":1`) is the canary.

Each planned batch runs as ONE D1 batch that first asserts the authority generation and schema version; the S2 input fence of every unit is inside it, so a unit planned from a stale read rolls its whole batch back. After the batches of a page the page is planned again (the readback): the cursor advances only when nothing remains. Re-running a settled page plans nothing.

| Answer | Meaning | Action |
| --- | --- | --- |
| `film_person_held` (409) | the Film/Person gate is held | stop until the hold is released |
| `read_failed` (409) | a read failed; `next` stands after the last settled page | repeat with that `next` |
| `batch_refused_or_unconfirmed` (409) | a fence or pin rolled the batch back, D1 refused it, or the answer was lost (see `failureClass`) | repeat the call with the returned `next`; stop if the same page fails three times |
| `readback_differs` (409) | the page still differs after its batches | repeat once; stop if it persists |
| `unavailable_units`, `over_reference_batch` (409) | nothing of that page was written | report to the owner |
| `authority_generation_moved`, `schema_version_moved` (409) | the pins are old | stop, read `status`, ask why they moved |

Rollback, as ONE batch so that the marker is never open over a partly deleted index:

```sql
UPDATE person_search_state SET state = 'closed' WHERE id = 1;
DELETE FROM person_search_term;
DELETE FROM person_search_sort;
```

Then plan again.

## Step 4: parity pass (read only on D1; same GO as step 2 or its own)

`{"mode":"parity","pages":20}` returns a `passId`; repeat `{"mode":"parity","passId":"<id>","pages":20}` until `complete: true`. Writers may keep running. The Worker holds the pass in a private R2 checkpoint, so a caller cannot skip a range or supply a count; concurrent calls of one pass cannot both advance it (`pass_changed_concurrently`).

* The Persons are cut into id ranges of at most `limit`. Before a range is read, its fingerprint is stored: Person count, record count, sum of the Person revisions and sum of the member records' revisions.
* When no range is pending, all fingerprints are recomputed in one query. A range that moved is walked again and its counts are replaced. The pass is complete when none moved. `movedRanges` and `pendingRanges` show the progress.
* A completed pass is checked again on every further call, so its answer is current at that call. A stored `complete` read any other way is historical.
* Only a hard pin ends a pass (`pins_moved`, start again): Person authority mode or generation, Film/Person gate or generation, schema version, the builder contract version, the marker.
* `read_failed` keeps what was walked; repeat the call with the same `passId`.

`gate.ok: true` requires `missing = stale = extra = unavailable = retiredWithoutRedirect = strays = 0` and authority `canonical`. `retiredWithoutRedirect` counts Persons with no record and no redirect: never admitted, so unsearchable. It blocks the gate and needs a separate decision, not a repeat. If differences remain, run step 3 again and start a new pass.

A stray (index rows whose Person row is gone) cannot be created while D1 enforces the foreign keys and `apply` does not remove one: a non-zero `strays` is a stop.

## Step 5: open the readiness marker (owner GO: open the Person search readiness marker)

`{"mode":"open_marker","passId":"<id>","confirmGo":true,"requestId":"<id>","expectedAuthorityGeneration":<n>,"expectedSchemaVersion":<v>}`.

The call needs a complete clean pass, completed at most 60 minutes ago (`pass_expired`) under the same hard pins (`pins_moved_since_pass`). It recomputes the fingerprints and walks at most 20 moved ranges (`pass_behind`: run `parity` again with the same `passId`). Then ONE batch asserts the hard pins, the global Person count, record count and revision sum of that last read, and the structure (every Person with a record has a sort row; every named sort row has a term; no sort row for a Person without a record), and opens. A writer that lands in between rolls the batch back; the call tries three times. `index_structure_broken` names what is broken. An open marker answers `already: true`.

Readback: `status` shows `marker: "open"`; `GET /api/admin/person-search?q=<a name>` answers results instead of `person_search_index_unbuilt`; a further parity pass is still clean. Rollback (manual, authorized write path): `UPDATE person_search_state SET state = 'closed' WHERE id = 1;` returns the reader to the typed `unavailable` immediately; no unit changes.

## Budgets and limits

| Quantity | Bound |
| --- | --- |
| Persons per page | 1 to 50 (default 50); other values are refused `invalid_limit`. `parity` also refuses a limit below one ten-thousandth of the Person count, rounded up (answered as `minimumLimit`), so a pass stays within the 2 MB bound value |
| Queries per page | 12 in the planner, fixed (10 in a parity range walk, which reads no global pins, plus the range's ids and fingerprint); `apply` adds one per batch and 12 for the readback. A call is at most 20 pages (1 000 Persons) |
| Settle | one query recomputes every range fingerprint (one bound JSON list; about 2 000 ranges at 100 000 Persons) and one query counts strays over both derived tables; their production duration is not measured (D1 limits a query to 30 s) |
| Pin reads | `dry_run` and `apply` read the planner's pins twice per page, each a full count of `person`, `person_record` and the Person revisions. About 95 500 Persons were measured on 12 Dec 2026 ([evidence](../evidence/film-person/air-763-v1-live-pass-with-retention-2026-12-12.md)); re-read the count before estimating a campaign |
| Rows read per page | at most 50 x (unit rows up to 7 681) term rows in the worst case; typical Persons hold tens of rows |
| Statements per batch | at most 950, bytes at most 1 000 000 (project references); a larger unit is flagged `overReference` |
| Provider | 100 bound parameters, 100 000 SQL bytes per statement, 2 000 000 bytes per string and row; one `db.batch()` is one query |

## Not authorized by this page

Schema apply, any production read or write, a backfill run, the marker opening, the Admin route, flags, Scheduled Tasks, Access, sync and cutover each need their own GO. Merging the planner or the operator grants none of them. Code is deployed by every merge to `main`, so deploy is not a step of this runbook.
