# Canonical Person in Admin: production activation plan (AIR-982 S7, prepared offline, not a GO)

Status: **an ordered plan for the owner. Nothing on this page is authorized or executed by merging it.** Every step is its own operation and **requires a separate, operation-specific owner GO** ([ADR 0270](../adr/0270-canonical-person-search-detail-and-owner-editor-in-admin.md) decision 9; [authorization levels](../process/authorization-and-escalation.md)). A GO for one step grants none of the others. Evidence and acceptance matrix: [AIR-982 closeout](../evidence/air-982-closeout-2026-12-22.md). The mechanics of steps 2 to 5 are in [the S3 runbook](person-search-index-backfill.md); this page orders them together with the owner command gate and the deploy, and does not repeat the statements.

Nothing is read from production for this page. The first action of every step is a fresh readback on the day.

## Step 0: preconditions read on the day (read only; owner GO for an authorized production read)

Read, never assume: `canonical_person_authority` (mode must be `canonical`, writes route open for the writers), the Film/Person marker (`film_person_authority`: `d1`, `open`), `catalog_enrichment_scope` row `person` (present, `activated`, `enabled`), the schema version, `personSearchIndexSchemaState` (`absent`), the number of Persons. **Stop** on a partial index schema, a legacy authority, or an open owner-review hold.

## Step 1: schema apply (**requires separate owner GO**)

* The owner assigns the migration number. [`migrations/staged/person-search-index.sql`](../../migrations/staged/person-search-index.sql) is unnumbered by design; no number is reserved or invented anywhere in the repository. The Controller delivers the numbered file (with the `schema_contract` guard and version step) under the [global D1 schema delivery gate](../process/agent-workflow.md#global-d1-schema-delivery-from-migration-0068). A deploy does not apply it.
* Precondition: step 0 readbacks; `personSearchIndexSchemaState` is `absent`.
* Readback: three tables and both indexes `present` with the staged columns; `person_search_term` and `person_search_sort` hold 0 rows; `person_search_state` holds exactly `(1, 'closed')`; `schema_contract` shows the new version.
* From this moment the Person writers maintain the index unit of every Person they touch, with the marker still `closed`.
* Rollback: drop the three tables and both indexes (a derived, droppable projection); writers return to the legacy path byte for byte; the reader answers `person_search_index_unbuilt`.

## Step 2: backfill dry run (**requires separate owner GO**; authorized read-only production read, needs an operator surface that does not exist yet)

* The planner `planPersonSearchBackfillPage` and `planPersonSearchStrayPage` are inert: no route, Workflow, Scheduled Task, MCP tool, cron or script imports them. A catalog-wide run is a new, separately approved delivery on the planner.
* Precondition: step 1 done and read back.
* Readback: counts only (`examined`, `exact`, `missing`, `stale`, `extra`, `retired`, `unavailable`, `overReferenceBatches`, `pinsStable`), never a name or a term.
* **Stop** on `unavailable > 0`, an unaccepted `overReferenceBatches > 0`, a partial schema, `person_authority_not_canonical`, or a moved pin.
* Rollback: none needed (read only).

## Step 3: backfill apply, per bounded campaign (**requires separate owner GO**)

* Precondition: step 2 clean or accepted by the owner. Each page is planned under fresh pins and each planned batch runs as ONE fenced batch; the cursor advances only over settled Persons.
* Readback: re-planning the page reports every Person `exact`. Idempotent: a settled page plans nothing.
* Rollback: truncate the two derived row tables (`DELETE FROM person_search_term; DELETE FROM person_search_sort;`) and re-plan; the marker stays `closed`.

## Step 4: parity pass (**requires separate owner GO**; the owner may optionally cover it in the GO of step 2 if that GO names it; read only)

* A full pass over both dimensions from the first key with identical pins, then `aggregatePersonSearchParity` and `evaluatePersonSearchActivationGate`. Required: `personsComplete`, `straysComplete`, `pinsStable`, `missing = stale = extra = unavailable = strays = failures = 0`, schema `present`, authority `canonical`. A single page's zero is not a pass.
* Rollback: none (read only); repeat step 3 for the Persons that differ and run step 4 again from the start.

## Step 5: open the readiness marker (**requires separate owner GO**)

* Only after step 4 returned `ok: true`. The operator runs exactly one statement through the authorized write path:

```sql
UPDATE person_search_state SET state = 'open' WHERE id = 1 AND state = 'closed';
```

* Readback: `SELECT state FROM person_search_state WHERE id = 1` is `open`; the reader answers name queries instead of `person_search_index_unbuilt`; a second parity pass is still clean.
* Rollback: `UPDATE person_search_state SET state = 'closed' WHERE id = 1;` (name and browse queries return to the typed `person_search_index_unbuilt` at once; id and key lookups and the card keep working without the index; no unit changes).

## Step 6: enable the owner command gate, the Person Enrichment scope (**requires separate owner GO**)

* What it is: the name editor, merge and undo routes answer `scope_off` until the `person` row of `catalog_enrichment_scope` has `activated = 1` and `enabled = 1`. That is the existing [Person scope activation (O4)](catalog-enrichment-producer.md), run with `activatePerson` under an exact owner GO. It is not reachable from the Admin route.
* **Product question, not decided here:** the same scope also starts the Person Enrichment lane (it then reads Persons and writes enrichment). If the owner wants the editor without the lane, a separate gate is a new delivery.
* Precondition: the O4 preflight of its runbook (schema, Film/Person marker `open`, Person authority `canonical`, owner-review writes open); step 5 done, so merges and undos find the index exact (with the index tables absent the writers skip the index and the merge unit bound is inert).
* Readback: the scope row, and an Admin owner preview that answers a preview instead of `scope_off`. The first production merge is performed by the owner on a chosen pair under the preview and digest, with the ledger and the card re-read as readback.
* Rollback: the scope is turned off through its own runbook; the routes answer `scope_off` again; recorded decisions stay (a merge is undone only by the exact undo).

## Step 7: deploy (**requires separate owner GO**)

* The code is merged to `main` but merge is not deploy. The Admin Person read routes (`/api/admin/person-search`, `/api/admin/person-id/...`) have no flag in the code: they exist as soon as the Worker is deployed and, while the index is absent or the marker is `closed`, name and browse queries answer the typed `person_search_index_unbuilt`; id and key lookups and the card work without the index. Deploy therefore opens the read routes; order it after steps 1 to 5 if the owner wants the first visible search to be complete.
* Precondition: green CI on the deployed commit; `build.mjs` output verified by the pipeline.
* Readback: `GET /api/admin/person-search?q=` ready, or `person_search_index_unbuilt` as expected before step 5; a card by id; zero writes in the GET audit.
* Rollback: redeploy the previous version (code only; the schema and rows stay and are harmless).

## Ordering note

Steps 1 to 5 can precede the deploy (the schema is applied without the code being deployed; writers already in production keep their legacy path until the tables exist), or the deploy can precede them (name and browse queries answer `person_search_index_unbuilt`). The owner chooses the order per step; each readback above is mandatory before the next GO is requested.

## Not authorized by this page

Schema apply, any production read or write, a backfill run, the marker opening, the Person scope, flags, Scheduled Tasks, Access, sync, cutover and deploy each need their own GO. Merging this plan grants none of them.
