# Person search index: schema apply, backfill and readiness marker (AIR-982, not a GO)

Status: **operator runbook for GO-gated steps; nothing on this page is authorized or executed by merging the code.** Steps 2 to 5 run through the owner-only MCP tool `person_search_index_operator` (`src/person-search-index-operator.js`) on the S3 planner (`src/person-search-index-reconciler.js`). The tool is inert: no route, Workflow, Scheduled Task or cron reaches either module, and nothing happens without a call. Every step that reads or writes production needs an operation-specific owner GO ([ADR 0270](../adr/0270-canonical-person-search-detail-and-owner-editor-in-admin.md) decision 9). Evidence: [planner (S3)](../evidence/d1-migration/person-search-index-s3-reconciler-2026-12-22.md), [operator](../evidence/d1-migration/person-search-index-operator-2026-12-22.md).

## The operator

Who can call it: whoever passes the owner-only `IPTV MCP` Access application and the Worker's own JWT check on `/mcp` (the owner, or an agent on the owner's IPTV connector under an explicit GO). Answers carry counts, an opaque cursor (`next`) and pins, never a name, a term or a Person id.

| `mode` | Arguments | Writes |
| --- | --- | --- |
| `status` (default) | none | none |
| `dry_run` | `after`, `limit` (1 to 50, default 50), `pages` (1 to 20, default 1) | none |
| `apply` | the same, plus `confirmGo: true`, `requestId` (8 to 64 of `A-Za-z0-9_-`), `expectedAuthorityGeneration`, `expectedSchemaVersion`, optional `acceptOverReference` | derived index rows |
| `parity` | `passId` (absent: start a pass), `limit`, `pages` | only the pass checkpoint, private R2 `person-search-backfill/air-982/<passId>.json` |
| `open_marker` | `passId`, `confirmGo: true`, `requestId`, both `expected*` pins | the readiness marker |

A mode refuses an argument it does not use (`argument_not_used_by_mode`). Absent tables answer `index_schema_absent`, a partial family `index_schema_inconsistent`; `apply` and `open_marker` also require Person authority `canonical` and unmoved pins, and refuse with `writes: 0`.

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
| `batch_refused_or_unconfirmed` (409) | a fence or pin rolled the batch back, D1 refused it, or the answer was lost | repeat the call with the returned `next`; stop if the same page fails three times |
| `readback_differs` (409) | the page still differs after its batches | repeat once; stop if it persists |
| `unavailable_units`, `over_reference_batch` (409) | nothing of that page was written | report to the owner |
| `authority_generation_moved`, `schema_version_moved` (409) | the pins are old | stop, read `status`, ask why they moved |

Rollback: `DELETE FROM person_search_term; DELETE FROM person_search_sort;` with the marker `closed`, then plan again.

## Step 4: parity pass (read only on D1; same GO as step 2 or its own)

`{"mode":"parity","pages":20}` returns a `passId`; repeat `{"mode":"parity","passId":"<id>","pages":20}` until `complete: true`. The Worker holds the position and the sums in the R2 checkpoint, so a caller cannot skip a range or supply a count; concurrent calls of one pass cannot both advance it (`pass_changed_concurrently`). `gate.ok: true` requires both walks complete from the first key, `missing = stale = extra = unavailable = strays = 0`, schema `present`, authority `canonical` and identical pins throughout.

The pins are the Person count, record count, sum of Person revisions, authority generation and marker. **Any Person write during the pass ends it** (`pins_moved`, start again), so the pass needs a window without Person writers (admission and Person Enrichment). The number of sort rows is compared between the start and the end of the pass; a manual edit of term rows during or after a pass is not detected, so none is allowed in that window. If differences remain, run step 3 again and start a new pass.

A stray (index rows whose Person row is gone) cannot be created while D1 enforces the foreign keys and `apply` does not remove one: a non-zero `strays` is a stop.

## Step 5: open the readiness marker (owner GO: open the Person search readiness marker)

`{"mode":"open_marker","passId":"<id>","confirmGo":true,"requestId":"<id>","expectedAuthorityGeneration":<n>,"expectedSchemaVersion":<v>}`.

Refused (`writes: 0`) unless the stored pass passes the gate, completed at most 60 minutes ago (`pass_expired`) and the pins and the number of sort rows are still those of the pass (`pins_moved_since_pass`); the batch that opens asserts them again. An open marker answers `already: true`.

Readback: `status` shows `marker: "open"`; `GET /api/admin/person-search?q=<a name>` answers results instead of `person_search_index_unbuilt`; a further parity pass is still clean. Rollback (manual, authorized write path): `UPDATE person_search_state SET state = 'closed' WHERE id = 1;` returns the reader to the typed `unavailable` immediately; no unit changes.

## Budgets and limits

| Quantity | Bound |
| --- | --- |
| Persons per page | 1 to 50 (default 20); other values are refused `person_search_reconcile_invalid` |
| Queries per page | 12 in the planner, fixed; `apply` adds one per batch and 12 for the readback. A call is at most 20 pages (1 000 Persons) |
| Pin reads | the planner reads the pins twice per page and each read counts `person`, `person_record` and the Person revisions in full; take the Person count from `dry_run` or a read-only count before estimating a campaign |
| Rows read per page | at most 50 x (unit rows up to 7 681) term rows in the worst case; typical Persons hold tens of rows |
| Statements per batch | at most 950, bytes at most 1 000 000 (project references); a larger unit is flagged `overReference` |
| Provider | 100 bound parameters, 100 000 SQL bytes per statement, 2 000 000 bytes per string and row; one `db.batch()` is one query |

## Not authorized by this page

Schema apply, any production read or write, a backfill run, the marker opening, the Admin route, flags, Scheduled Tasks, Access, sync and cutover each need their own GO. Merging the planner or the operator grants none of them. Code is deployed by every merge to `main`, so deploy is not a step of this runbook.
