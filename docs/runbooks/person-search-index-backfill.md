# Person search index: schema apply, backfill and readiness marker (AIR-982, not a GO)

> **MCP location ([AIR-1093](https://trello.com/c/NECmexXs)):** `person_search_index_operator` is on [`/mcp/ops`](../reference/api/mcp.md#mcpops-operators-and-diagnostics) (connector `IPTV MCP Ops`), not on `/mcp`.

**State (23 December 2026):** the backfill finished and the marker was opened ([evidence](../evidence/d1-migration/air-982-backfill-marker-open-2026-12-23.md)). Steps 1 to 5 are done; the text below remains the procedure for a repair or a rebuild, each under its own GO. A change to the rules the unit depends on (for example `originalName()`) does not show in production by itself ([gap](../evidence/d1-migration/air-982-backfill-marker-open-2026-12-23.md#gap-only-a-parity-pass-detects-such-a-change)): follow [After a change of the unit rules](#after-a-change-of-the-unit-rules).

Status: **operator runbook for GO-gated steps; nothing on this page is authorized or executed by merging the code.** Steps 2 to 5 run through the owner-only MCP tool `person_search_index_operator` (`src/person-search-index-operator.js`) on the S3 planner (`src/person-search-index-reconciler.js`). Without an owner call nothing happens: no route, Workflow or Scheduled Task reaches either module. The only thing that runs by itself is the [self-running parity pass](#self-running-parity-pass-air-980) after an owner `start`. Every step that reads or writes production needs an operation-specific owner GO ([ADR 0270](../adr/0270-canonical-person-search-detail-and-owner-editor-in-admin.md) decision 9). Evidence: [planner (S3)](../evidence/d1-migration/person-search-index-s3-reconciler-2026-12-22.md), [operator](../evidence/d1-migration/person-search-index-operator-2026-12-22.md).

## The operator

Who can call it: whoever passes the owner-only `IPTV MCP Ops` Access application and the Worker's own JWT check on `/mcp/ops` (the owner, or an agent on the owner's IPTV connector under an explicit GO). Answers carry counts, a cursor (`next`) and pins, never a name or a term. The cursor is a base64url-encoded Person id: not readable at a glance, but not encrypted, and a Person id can spell a name.

| `mode` | Arguments | Writes |
| --- | --- | --- |
| `status` (default) | none | none |
| `dry_run` | `after`, `limit` (1 to 50, default 50), `pages` (1 to 20, default 1) | none |
| `apply` | the same, plus `confirmGo: true`, `requestId` (8 to 64 of `A-Za-z0-9_-`; a log correlation id only, not an idempotency key or a receipt), `expectedAuthorityGeneration`, `expectedSchemaVersion`, optional `acceptOverReference` | derived index rows |
| `parity` | `passId` (absent: start a pass), `limit`, `pages` | only the pass checkpoint, private R2 `person-search-backfill/air-982/<passId>.json` |
| `open_marker` | `passId`, `confirmGo: true`, `requestId`, both `expected*` pins | the readiness marker |
| `start` | `confirmGo: true`, `requestId`, both `expected*` pins, optional `passId` | only the run state, private R2 `person-search-backfill/air-982/autorun.json` |
| `stop` | none | only the run state |

A mode refuses an argument it does not use (`argument_not_used_by_mode`). Absent tables answer `index_schema_absent`, a partial family `index_schema_inconsistent`; `apply` and `open_marker` also require Person authority `canonical`, the Film/Person gate `open` (`film_person_held`, `film_person_not_open`; asserted again inside each batch) and unmoved pins, and refuse with `writes: 0`. A failed batch or read answers a failure class only (`fence`, `constraint`, `overloaded`, `transport`, `unknown`) and the batch index, never the database text.

**No intent, receipt or pre-image.** ADR 0270 decision 3 asked the reconciler for its own intent, receipt, readback and recovery with a pre-image. The operator keeps the readback and plans again from the authority; the owner accepted the absence of the rest on 2026-12-22 (the dated amendment note in decision 3), because the index is fully rebuildable.

## What the planner does (read only)

`planPersonSearchBackfillPage(db, {after, limit, withStatements})` examines at most `limit` Persons (default 20, maximum 50, a fixed 9 queries whatever the size) strictly after the cursor `after`, in `person.id` order. It reads no whole-table pins unless the caller asks (`globalPins`, for `aggregatePersonSearchParity`; the operator never does). For each Person it rebuilds the expected unit from the **authority** (the S7 `person_record*` membership and name rows, never a legacy cache and never the stored index) and compares it as a whole with the stored term and sort rows:

| Verdict | Meaning | Planned action |
| --- | --- | --- |
| `exact` | stored unit equals the expected unit | none |
| `missing` | Person with members, no stored row | `build` (the S2 unit replace, behind the S2 input fence) |
| `stale` | Person with members, stored unit differs (missing, extra or changed rows, or the sort row) | `repair` (same statements) |
| `extra` | Person **without** members (retired merge source, redirect source) that still holds rows | `delete` the unit; such a Person must never be a result |
| `retired` | Person without members and without rows | none (correct) |
| `unavailable` | unit unplannable (typed code, listed, never skipped silently) | none; blocks the gate |

Actions are packed in id order into batches of at most 950 statements and 1 000 000 bytes (repository references, not provider limits), a unit never split; a unit alone above them is a batch flagged `overReference` for the owner to see (the provider limits, 100 bound parameters, 100 000 SQL bytes, 2 000 000 bytes per string or row, hold for every unit, see the S1/S2 evidence). `planPersonSearchStrayPage` is the second dimension: index rows whose Person row no longer exists. `aggregatePersonSearchParity` and `evaluatePersonSearchActivationGate` judge a whole pass. The planner never writes a unit, **never writes `person_search_state`** and opens no transaction.

## After a change of the unit rules

A stored unit is computed from the rules of the deployed code, but a deploy rewrites no unit and the open marker does not record the builder version. `tests/person-search-index-inputs-golden.mjs` fails when a change makes the unit of one of its fixture Persons differ (name choice, name policy, declared language, fold, builder, the writer's reads).

**In the PR that changes the rules (author):**

1. Raise `PERSON_SEARCH_BUILDER_VERSION` in `src/domain/person-search-index.js`.
2. Add the new version's digests to the golden test (the failure message prints them) and to the builder's own digest table in `tests/person-search-index-builder.mjs`, even if that one is unchanged. Never replace the digests of a delivered version. Update the `builder version` mentions of any parity evidence, if the PR adds one.
3. State in the PR that a parity pass is due after deploy.

A new branch of a name rule that no fixture reaches is not detected: add a case for it in the same PR. If a case is added without a rule change, its digest is added to the current version.

**After the deploy (the card's Delivery Controller):** the card stays in `Верификация` until the index matches the new rules.

1. Ask the owner for one GO that covers the production reads of parity and, on differences, the `apply`.
2. Run [step 4](#step-4-parity-pass-read-only-on-d1-same-go-as-step-2-or-its-own) with a new pass (a pass of the previous version ends on the version pin).
3. If `gate.ok` is false with `missing`, `stale` or `extra` units, run [step 3](#step-3-backfill-apply-owner-go-run-the-backfill-per-bounded-campaign) and then a new parity pass, until `gate.ok`. Any other defect counter follows step 4.

The marker stays `open` throughout (`apply` and `parity` do not need it closed). Until the repair ends, search answers from units of both rule sets. Nothing runs either step automatically.

## Preconditions common to every step

* No Workflow instance started on code older than `6020c076` (the S2 writer seam) is still running: such an instance writes names without maintaining units. Check the running instances before the apply and before step 5.
* ADR 0270 Accepted; S1 (builder, staged schema), S2 (writers keep every touched Person's unit exact in their own fenced batch) and S4 (reader) merged. Writers maintain units from the moment the tables exist, with the marker still `closed`, so a backfill never races a writer that skips the index.
* The owner assigned 0092 (22 Dec 2026) and the numbered [`migrations/0092_person_search_index.sql`](../../migrations/0092_person_search_index.sql) is delivered (the staged carrier plus the `schema_contract` guard and version step). Assignment and delivery are not an apply GO. A deploy does not apply it.
* Read the live state on the day (roadmap, GitHub, authorized read-only observation), not this page.

## Step 1: schema apply (owner GO: apply the numbered migration)

**Done on 22 Dec 2026** ([evidence](../evidence/d1-migration/air-982-0092-apply-2026-12-22.md)). Do not repeat it; the text below is the plan it followed. Steps 2 to 5 have no GO from that apply. Step 3 was later started under its own GO and [stopped early](../evidence/d1-migration/air-982-0092-apply-2026-12-22.md#backfill-started-and-stopped) on `read_failed` (`overloaded`). After the fix, steps 3 to 5 [completed on 23 Dec 2026](../evidence/d1-migration/air-982-backfill-marker-open-2026-12-23.md).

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

## Step 2: dry run (owner GO: authorized read-only production read)

1. `{"mode":"status"}`. Expect `schemaState: "present"`, `marker: "closed"`, `authorityMode: "canonical"`; record `expect`.
2. `{"mode":"dry_run","limit":50,"pages":20}`, then the same with `"after":"<next>"` until `reachedEnd: true`.

Record the sums of `counts` (`examined`, `exact`, `missing`, `stale`, `extra`, `retired`, `unavailable`, `indexedPartial`, `missingRows`, `extraRows`, `overReferenceBatches`, `d1Queries`), `batches` and `unavailableByCode`. **Stop** on `unavailable > 0`, `overReferenceBatches > 0` not accepted by the owner, or a schema or authority refusal. `pinsStable` is about the hard pins of step 4 during the call: `false` means one moved, so read `status` before going on. It does not report data writers; only the parity pass proves the data.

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

**Footer Person counts (AIR-1184), if applied:** drop their two delete triggers before this rollback, see [the footer counts runbook](person-footer-counts-apply.md#other-operations-that-meet-these-triggers).

Rollback, as ONE batch so that the marker is never open over a partly deleted index:

```sql
UPDATE person_search_state SET state = 'closed' WHERE id = 1;
DELETE FROM person_search_term;
DELETE FROM person_search_sort;
```

Then plan again.

## Step 4: parity pass (read only on D1; same GO as step 2 or its own)

`{"mode":"parity","pages":20}` returns a `passId`; repeat `{"mode":"parity","passId":"<id>","pages":20}` until `complete: true`. Writers may keep running. The Worker holds the pass in a private R2 checkpoint, so a caller cannot skip a range or supply a count; concurrent calls of one pass cannot both advance it (`pass_changed_concurrently`).

* A call settles (recomputes all fingerprints) at most twice; while writers keep moving ranges it answers `complete: false` and the next call continues. The Person count behind `minimumLimit` is read once, when the pass starts.
* The Persons are cut into id ranges of at most `limit`. Before a range is read, its fingerprint is stored: Person count, record count, sum of the Person revisions and sum of the member records' revisions.
* When no range is pending, all fingerprints are recomputed in one query. A range that moved is walked again and its counts are replaced. The pass is complete when none moved. `movedRanges` and `pendingRanges` show the progress.
* A completed pass is checked again on every further call, so its answer is current at that call. A stored `complete` read any other way is historical.
* Only a hard pin ends a pass (`pins_moved`, start again): Person authority mode or generation, Film/Person gate or generation, [the schema the verdicts depend on](#the-schema-pin-of-a-pass), the builder contract version, the marker. A migration that touches none of that does not end it.
* `read_failed` keeps what was walked; repeat the call with the same `passId`.

`gate.ok: true` requires `missing = stale = extra = unavailable = retiredWithoutRedirect = strays = 0` and authority `canonical`. `retiredWithoutRedirect` counts Persons with no record and no redirect: never admitted, so unsearchable. It blocks the gate and needs a separate decision, not a repeat. If differences remain, run step 3 again and start a new pass.

A stray (index rows whose Person row is gone) cannot be created while D1 enforces the foreign keys and `apply` does not remove one: a non-zero `strays` is a stop.

### The schema pin of a pass

A pass does not pin the global `schema_contract` version. It pins two things, both fail closed (`src/person-search-schema-pin.js`):

* **The live definitions:** a digest of the `sqlite_master` entries that can change a verdict: the definitions of every table the planner, the fingerprints, the stray count, the structure check and the hard pins read (`person`, `person_redirect`, `person_record`, `person_dimension`, `person_localization_source`, `person_record_alias`, `canonical_revision`, `canonical_person_authority`, `film_person_authority`, the three `person_search_*` tables), every `UNIQUE` index on them, every index of the three `person_search_*` tables (queries name them with `INDEXED BY`; `open_marker` also asserts in its batch that the two exist), every trigger anywhere that writes one of them (directly or through other triggers or cascading foreign keys), and every trigger with `RAISE` on them or on a table that reaches them. An index or trigger that cannot be read is covered. A non-unique index of another table, or a trigger that writes only other tables and has no `RAISE` on a covered table (the footer triggers of 0112), changes no row and does not end a pass. A change of what is covered ends the pass even with no version move. `open_marker` also asserts inside its batch that every trigger and every object on those tables is as it read them; a change that leaves the pins is read again by the next of its three attempts.
* **The migrations in between:** the fingerprints cannot see a data write that moves no revision, so each version above the pass's own must be a migration file of the deployed commit (read at build time, no list to maintain) that writes and redefines none of those tables, nor a table that reaches one through a trigger or a chain of cascading foreign keys. A file that cannot be read, or a version the Worker does not know ends the pass.

The `expected*` pins of `apply` and `open_marker` stay the current global version: they cover one batch. Read them with `status` right before the call.

**A pass stored by an earlier form of the pin** (the checkpoint has no `schemaPinForm`). Two forms exist:

* **A digest over every object on those tables and every writing trigger.** It is verified, not trusted: the same digest over the live schema, without the harmless indexes and triggers that the migrations above the pass's version created, must equal the stored one. Then everything the earlier form read is unchanged and nothing of it has gone. All other pins and the migration analysis must hold as for any pass. A pass so verified continues under the current form; one that had ended `pins_moved` is taken up again only if the version moved forward and those migrations' objects are what differs. This is the case of the pass ended by 0112. Anything else stays ended: a harmless change no migration made, a removed index, a redefined trigger.
* **No digest, only the version.** It is judged by the migration files alone, where an index or trigger created on one of those tables, and any `DROP TRIGGER`, `DROP INDEX` or `DROP VIEW` in between, also end it.

**A migration applied before its Worker is deployed** (a schema version above every migration file of the deployed commit) does not end a pass. While the other hard pins, the live definitions and the newer migrations the Worker does know leave the pass valid (the live definitions are compared only for a pass that stores a current-form digest; an older pass waits and is judged after the deploy), `parity` and `open_marker` answer `schema_ahead_of_worker`, examine nothing and write nothing (a portion during which the migration lands is dropped whole). The Worker that knows the version judges the move as above. Deploy it; do not start a new pass.

**The end reason.** A pass that ends now stores `endReason` (the names of the hard pins that moved, the two versions, the time), shown by `parity`. Such a pass stays ended.

**A checkpoint with no `endReason` under the current form** (stored before reasons were recorded) is taken up again only if the schema version has since moved forward, every other pin is identical, the stored digest equals the live one, every migration above the stored version is in the deployed code and writes no pinned table, and the checkpoint holds no difference and no stray. This is the pass `455446f1-d266-4774-867d-0094f74bfbfa`, ended on 26 Dec 2026 `pins_moved` when 0114 was applied before its Worker was deployed. **What this cannot detect**, because the old end stored no cause: another end that has since reverted (a marker closed and opened again, or the derived tables emptied, by hand with the rollback below; a covered object added and dropped by hand). Authority and Film/Person generations only grow, so an end by them stays. The range fingerprints are still recomputed, but they do not cover the derived tables of walked ranges. If any such operation happened after the pass started, start a new pass.

**A Worker rollback** to code from before `schemaPinForm` 2 ends a pass stored in this form for good: the older code finds another digest and records `pins_moved`, and the current code never takes up a pass of its own form. Run `stop` before such a rollback; if a portion or a `parity` call already ran on the old code, it recorded no `endReason`, and the rule above decides after a forward version move; otherwise start a new pass.

**To resume a pass ended by 0112** (owner GO as for any `start`, after the deploy of this code): read `status` for `expect` and the `passId` in `autorun`, then `{"mode":"start", ..., "passId":"<that id>"}`. A refusal `pass_pins_moved` means the verification above failed: start a new pass, do not edit the checkpoint.

## Self-running parity pass (AIR-980)

For a pass that would otherwise need thousands of approved calls. One owner GO covers one `start` and every read until the run stops.

1. `status`, and read `expect`.
2. `{"mode":"start","confirmGo":true,"requestId":"<id>","expectedAuthorityGeneration":<n>,"expectedSchemaVersion":<v>,"passId":"<id of the pass to continue>"}`. Without `passId` `start` creates a new pass and its `passId` is in the answer and in `status`. `start` refuses a pass that ended on moved pins and cannot be taken up again ([the schema pin](#the-schema-pin-of-a-pass); `pass_pins_moved`) or holds differences (`pass_has_defects`). Do not call `parity` for that pass while it runs: the loser of the two answers `pass_changed_concurrently` and its portion is lost.
3. Read `status`: `autorun` holds `running`, `stopped`, `passId`, `portions`, `overloads`, `movedPortions` and `progress` (`examined`, `ranges`, `pendingRanges`, `defects`, `gate`). Counts only.
4. `{"mode":"stop"}` ends it (no D1 read, so it works during an overload). A portion already running finishes and saves its part of the pass.

**How it runs.** The existing `1-59/2 * * * *` cron takes one `parity` portion (`limit` 50, `pages` 5) as its own promise with its own catch. A 15 minute lease in the state object stops portions from overlapping. No portion starts from 15:30 to 17:30 UTC (EPG run). It calls no other mode: nothing writes the index, and `apply` and `open_marker` stay owner calls. With no run, the tick costs one R2 read.

**It waits** on `schema_ahead_of_worker`: a retry about every 5 minutes (`schemaWaits`), and after 24 in a row (about 2 hours of retries outside the EPG window) it stops with that reason. Deploy the Worker, then `start` with the same `passId`.

**It stops for good** (`stopped`): `complete`; `gate_refused`; `defects` (any of `missing`, `stale`, `extra`, `unavailable`, `retiredWithoutRedirect`, `strays`); `pins_moved`; `unknown_error` or another refusal of `parity` by its name; `overloaded` (6 overloaded or transport-failed portions in a row, each at least 5 minutes after the last; a longer wait stored by an earlier version of the code is cut to 5 minutes); `portion_never_finished` (3 invocations cut off in a row); `not_converging` (40 portions over the run whose final settle still found moved ranges, which bounds the whole-catalog settles; or 40 portions in a row that only re-checked a moving range and got nowhere; re-checks during a walk that advances do not count); `owner`. 

**Resuming.** After `owner`, `overloaded`, `portion_never_finished`, `not_converging`, `unknown_error`, `schema_ahead_of_worker` or another refusal that leaves the pass clean, a new `start` with the same `passId` continues it (after the cause is gone). After `defects`, `gate_refused` or a `pins_moved` that [the schema pin](#the-schema-pin-of-a-pass) does not clear it is refused: repair as in step 3 where there are differences, then start a new pass. A real difference repaired without a revision move (an `apply`) stays in the counts of the old pass, so it always needs a new pass.

A difference is counted only when the range's fingerprint is the same after the read as before it; a range that moved meanwhile stays pending and is walked again.

**Time.** A portion examines at most 250 Persons, so the remaining 180 000 or so (of about 243 000; the rest were walked by manual calls) take at least 720 portions: about 24 hours of firing, about 26 to 27 hours with the pause. Overloads and moved ranges add to it.

**After `complete`,** `open_marker` still needs a pass completed at most 60 minutes ago: call `parity` with its `passId` once to refresh it.

## Step 5: open the readiness marker (owner GO: open the Person search readiness marker)

`{"mode":"open_marker","passId":"<id>","confirmGo":true,"requestId":"<id>","expectedAuthorityGeneration":<n>,"expectedSchemaVersion":<v>}`.

The call needs a complete clean pass, completed at most 60 minutes ago (`pass_expired`) under hard pins that still hold (`pins_moved_since_pass`). It recomputes the fingerprints and walks at most 20 moved ranges (`pass_behind`: run `parity` again with the same `passId`). Then ONE batch asserts the hard pins, the global Person count, record count and revision sum of that last read, and the structure (every Person with a record has a sort row; every named sort row has a term; no sort row for a Person without a record), and opens. A writer that lands in between rolls the batch back; the call tries three times. `index_structure_broken` names what is broken. An open marker answers `already: true`.

Readback: `status` shows `marker: "open"`; `GET /api/admin/person-search?q=<a name>` answers results instead of `person_search_index_unbuilt`; a further parity pass is still clean. Rollback (manual, authorized write path): `UPDATE person_search_state SET state = 'closed' WHERE id = 1;` returns the reader to the typed `unavailable` immediately; no unit changes.

## Budgets and limits

| Quantity | Bound |
| --- | --- |
| Persons per page | 1 to 50 (default 50); other values are refused `invalid_limit`. `parity` also refuses a limit below one ten-thousandth of the Person count at the start of the pass, rounded up (answered as `minimumLimit`), so a pass stays within the 2 MB bound value |
| Queries per page | 9 in the planner, fixed (8 in a parity range walk, which does not read the marker, plus the range's ids and fingerprint); `apply` adds one per batch and 9 for the readback. A call is at most 20 pages (1 000 Persons) |
| Settle | one query recomputes every range fingerprint (one bound JSON list; about 2 000 ranges at 100 000 Persons) and one query counts strays over both derived tables; their production duration is not measured (D1 limits a query to 30 s) |
| Rows read per call ([measurement](../evidence/d1-migration/person-search-page-cost-2026-12-22.md): local D1, 241 102 Persons, `limit` 50, 15 synthetic term rows each) | `dry_run` page 1 200; `apply` page 3 100 to 4 400; `parity` page about 1 500; all in proportion to the page. The call that starts a pass adds one Person count (243 000 in total). Real units hold more rows, so a real page costs more |
| Whole-catalog reads | the settle plus the stray count: 5.3 million rows in that measurement, once when a pass completes, again on every later `parity` call of a completed pass and on each `open_marker` attempt (which also checks the structure in its batch). Do not repeat calls on a completed pass without need |
| Rows read per page | at most 50 x (unit rows up to 7 681) term rows in the worst case; typical Persons hold tens of rows |
| Statements per batch | at most 950, bytes at most 1 000 000 (project references); a larger unit is flagged `overReference` |
| Provider | 100 bound parameters, 100 000 SQL bytes per statement, 2 000 000 bytes per string and row; one `db.batch()` is one query |

## Not authorized by this page

Schema apply, any production read or write, a backfill run, the marker opening, the Admin route, flags, Scheduled Tasks, Access, sync and cutover each need their own GO. Merging the planner or the operator grants none of them. Code is deployed by every merge to `main`, so deploy is not a step of this runbook.
