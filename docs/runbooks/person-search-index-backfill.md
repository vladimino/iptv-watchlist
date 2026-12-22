# Person search index: schema apply, backfill and readiness marker (AIR-982 S3, prepared offline, not a GO)

Status: **operator runbook for GO-gated steps; nothing on this page is authorized or executed by merging the code.** The planner (`src/person-search-index-reconciler.js`) is inert: no route, Workflow,
Scheduled Task, MCP tool, cron or script imports it, so it has **no production entry point**. Every step below that reads or writes production needs (a) an operation-specific owner GO ([ADR 0270](../adr/0270-canonical-person-search-detail-and-owner-editor-in-admin.md) decision 9)
and (b) for steps 3 to 5, an operator surface that does not exist yet. As for Film ([AIR-971](https://trello.com/c/z5CFPMnS) retired its backfill tool), a catalog-wide convergence is a new, separately approved delivery on the planner. Evidence: [AIR-982 S3](../evidence/d1-migration/person-search-index-s3-reconciler-2026-12-22.md).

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

## Step 2: dry run (owner GO: authorized read-only production read, needs an operator surface)

Walk `planPersonSearchBackfillPage` from `after=''` with `withStatements:false` until `reachedEnd`, then `planPersonSearchStrayPage` the same way. The output is counts, Person ids and byte figures, never a name or a term. Record: `examined`, `exact`, `missing`, `stale`, `extra`, `retired`, `unavailable`, `indexedPartial`, `missingRows`, `extraRows`, the batch count, `overReferenceBatches`, `d1Queries` per page and `pinsStable`. **Stop** on `unavailable > 0`, `overReferenceBatches > 0` not accepted by the owner, a partial schema (`person_search_index_schema_inconsistent`), `person_authority_not_canonical` in the pins, or a moved pin.

## Step 3: backfill apply (owner GO: run the backfill, per bounded campaign)

For each page: plan with `withStatements:true` under fresh pins, execute each planned batch as ONE fenced batch (the authority generation and schema pins asserted inside, as the writers do; the S2 input fence of every unit is already in the batch, so a unit planned from a stale read rolls its whole batch back and writes nothing), advance the cursor only over Persons whose batch settled, and record the cursor so an interruption resumes from it. Re-planning the page is the readback: it must report every Person of the page `exact`. The step is idempotent: re-running a settled page plans nothing. Concurrent writer activity is expected and safe (writers keep their own units exact; the fence makes a conflicting plan fail whole and the page is re-planned). Stop on any refusal that is not a clean fence rollback, a typed `unavailable`, or a batch the provider refuses.

## Step 4: parity pass (read only; same GO as step 2 or its own)

A full pass over both dimensions from the first key with `limit` pages, identical pins at every page, then `aggregatePersonSearchParity` and `evaluatePersonSearchActivationGate`. Required: `personsComplete`, `straysComplete`, `pinsStable`, `missing = stale = extra = unavailable = strays = failures = 0`, schema `present`, Person authority `canonical`. A single page's zero is not a pass (a skipped range or a resumed pass without the first page fails the gate). If any row is non-zero, repeat step 3 for those Persons and run step 4 again from the start.

## Step 5: open the readiness marker (owner GO: open the Person search readiness marker)

Only after step 4 returned `ok: true`, in the same authorized window. The planner never does this; the operator runs exactly one statement through the authorized write path:

```sql
UPDATE person_search_state SET state = 'open' WHERE id = 1 AND state = 'closed';
```

Readback: `SELECT state FROM person_search_state WHERE id = 1` is `open` (the reader's `READY_SQL` verdict is `open`), the reader answers name queries instead of `person_search_index_unbuilt`, and a second parity pass is still clean. Opening the Admin read route in production is a different GO (ADR 0270 decision 9). Rollback: `UPDATE person_search_state SET state = 'closed' WHERE id = 1;` returns the reader to the typed `unavailable` immediately; no unit changes.

## Budgets and limits

| Quantity | Bound |
| --- | --- |
| Persons per page | 1 to 50 (default 20); other values are refused `person_search_reconcile_invalid` |
| Queries per page | 12 (schema probe, 2 pin reads, 2 marker reads, Person page, 4 world reads, terms, sort), fixed |
| Rows read per page | at most 50 x (unit rows up to 7 681) term rows in the worst case; typical Persons hold tens of rows |
| Statements per batch | at most 950, bytes at most 1 000 000 (project references); a larger unit is flagged `overReference` |
| Provider | 100 bound parameters, 100 000 SQL bytes per statement, 2 000 000 bytes per string and row; one `db.batch()` is one query |

## Not authorized by this page

Schema apply, any production read or write, a backfill run, the marker opening, the Admin route, flags, Scheduled Tasks, Access, sync and cutover each need their own GO. Merging the planner grants none of them. Code is deployed by every merge to `main`, so deploy is not a step of this runbook.
