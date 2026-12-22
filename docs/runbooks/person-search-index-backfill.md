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
* The owner assigned 0092 (22 Dec 2026) and the numbered [`migrations/0092_person_search_index.sql`](../../migrations/0092_person_search_index.sql) is delivered (the staged carrier plus the `schema_contract` guard and version step). Assignment and delivery are not an apply GO. A deploy does not apply it.
* Read the live state on the day (roadmap, GitHub, authorized read-only observation), not this page.

## Step 1: schema apply (owner GO: apply the numbered migration)

**Package.** `migrations/0092_person_search_index.sql`, SHA-256 `8d6e5920fee9e1ae38e0d7f77a6c1e2a19fb69287801a1a4a02491de42d95a99`, git blob `b08561de0c81dfdc8d69479ce6600cf79dc6828f`. Predecessor: 0091, applied and accepted ([evidence](../evidence/d1-migration/air-976-0091-apply-2026-12-21.md)); re-read the live version in the same session. Carrier `migrations/staged/person-search-index.sql`, SHA-256 `db340ff1a1dd992236a38fa322263b54846fafa25a8415f576b2747fa7011dfd`, git blob `bc3b601e64b4090bc78c924c55902468f3368a89`. Target: production D1 `iptv`, `3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb`. Window `--window v91` of `scripts/d1-migration-window-production.mjs`, reference `scripts/d1-migration-window-v91-reference.json`. Verify the pins against the merged bytes, then derive the digests at the exact GO checkout:

```
node -e "import('./scripts/d1-migration-window-production.mjs').then(o=>console.log('v91',o.v91ManifestSha256(),'operator',o.operatorSha256()))"
```

**Command** (`--status` writes nothing; `--apply` needs a GO that names the checkout, both digests and the versions):

```
node scripts/d1-migration-window-production.mjs --target iptv --window v91 --status
node scripts/d1-migration-window-production.mjs --target iptv --window v91 --apply --through 92 --start 91 --confirm apply --manifest-sha256 <v91 manifest digest> --operator-sha256 <operator digest>
```

One atomic batch, no retry, restore or downgrade. A wrong predecessor, a partial schema or a repeat is refused before any write.

**Expected write set and cost.** Three tables, two indexes, one marker row and the contract row. No existing row is read for rewrite or changed, no index is built over existing data, no backfill. No quiet window is required for the DDL.

**Pre-apply checks (read only, under the same GO as `--status`).** Run in the apply session and record the results. P1 and P2 are stop conditions; the others size the behavior change and are reported before `--apply`.

```sql
-- P1: expect 91
SELECT version FROM schema_contract WHERE id=1;
-- P2: expect no row
SELECT type,name FROM sqlite_master WHERE name LIKE 'person_search%';
-- P3: reviewed localization rows that are not the owner's (an owner write over one is written and also recorded as held)
SELECT COUNT(*) AS n FROM person_dimension WHERE dimension='localization' AND status='reviewed' AND COALESCE(authority,'')<>'owner';
-- P4: legacy Persons without a record that already hold localization data (their admission needs the fix shipped with 0092)
SELECT COUNT(*) AS n FROM person p WHERE NOT EXISTS (SELECT 1 FROM person_record r WHERE r.record_id=p.id)
  AND (EXISTS (SELECT 1 FROM person_dimension d WHERE d.person_id=p.id AND d.dimension='localization')
    OR EXISTS (SELECT 1 FROM person_localization_source s WHERE s.person_id=p.id));
-- P5: unusual legacy name aliases (unreadable provenance, a non-text source, or a value outside 1 to 300 characters)
SELECT COUNT(*) AS n FROM person_alias WHERE kind='name' AND CASE
  WHEN NOT json_valid(COALESCE(provenance_json,'null')) THEN 1
  WHEN COALESCE(json_type(provenance_json,'$.source'),'text')<>'text' THEN 1
  ELSE length(value) NOT BETWEEN 1 AND 300 END;
-- P6: the largest credit lists (each credited Person adds statements to that Film's write)
SELECT film_id,COUNT(*) AS n FROM film_person_credit GROUP BY film_id ORDER BY n DESC LIMIT 10;
-- P7: the largest name counts of one Person, record aliases and legacy aliases
SELECT person_id,COUNT(*) AS n FROM person_record_alias WHERE kind='name' GROUP BY person_id ORDER BY n DESC LIMIT 10;
SELECT person_id,COUNT(*) AS n FROM person_alias WHERE kind='name' GROUP BY person_id ORDER BY n DESC LIMIT 10;
-- P8: the Person authority mode
SELECT mode,generation FROM canonical_person_authority WHERE id=1;
```

**Order.** Merge and deploy of the numbered package come first; the apply follows under its own GO. The serving Worker must include the admission fix delivered with 0092: a writer that admits a record of a legacy Person also reads the localization row and sources that Person already holds. A Worker without it refuses such a write (`film_person_precondition`, nothing written) once the tables exist.

**Compatibility.**

| Code | Schema v91 (tables absent) | Schema v92 (tables present) |
| --- | --- | --- |
| Worker before the S2 writer seam | works | works: it never names the tables |
| Current Worker | works: a writer adds one column probe and nothing else, the reader answers `person_search_index_unbuilt` | writers maintain units in their own fenced batch; the reader stays `person_search_index_unbuilt` while the marker is `closed` |

The apply is therefore a behavior change for Person writers, not only a schema change. A name input changed between a writer's read and its batch (for example an owner review landing in between) now refuses that batch whole, where without the tables the in-batch guards let it commit; the retry plans from the stored row. Their batches grow with the credit list and by input fences and unit rows (beyond the project's statement and byte references for large units, inside the provider limits; [S2 evidence](../evidence/d1-migration/person-search-index-s2-writer-seam-2026-12-21.md)), and a unit model that disagrees with a batch rolls that whole batch back. No serving code requires an exact schema version: version checks are floors, except the canonical write pins, which compare with the version read for that operation. A write that reads the pins before the apply and commits after it refuses once without writing. An operator approval that froze `schemaVersion` 91 (`approvedPins`) is refused after the apply and needs a new approval.

**Batch growth.** With the tables present every loaded Person of a write adds its input fence (four statements) and every changed one its unit rows. A 129-credit write of already admitted Persons grows from 41 to 537 statements. A 129-credit write that admits 129 legacy Persons grows from 20 statements to 923 with no names and 1,052 with one legacy name each; the worst case measured, in the independent review of this change, is 1,310 statements, above the 950-statement repository reference (a project figure, not a provider limit).

**Readbacks.** Before: `--status` shows version 91, a verified chain, no `person_search` object, decision `apply`. After: version 92, one contract row, verified chain, the three tables and both indexes (`personSearchIndexSchemaState` is `present`), `person_search_state` exactly `(1, 'closed')`. `person_search_term` and `person_search_sort` hold 0 rows unless a Person writer ran after the apply; rows written by a writer are expected. Then an independent Controller readback and dated evidence. A lost response is never read as not landed.

**Stop and recovery.** Stop on a live version other than 91, an unverified chain, an existing `person_search` object, a digest mismatch or an ambiguous readback. The tables are a derived, droppable projection: under a separate owner decision, drop all three tables in ONE batch (their indexes go with them). A partial drop leaves the schema `inconsistent` and every Person writer refuses:

```sql
DROP TABLE person_search_term;
DROP TABLE person_search_sort;
DROP TABLE person_search_state;
```

After that batch writers return to their previous path and the reader answers `person_search_index_unbuilt`. The version stays 92 (no downgrade), so the chain no longer matches the reference and a later migration needs that reconciled first. A code rollback does not drop anything. A database restore is not the recovery.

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
