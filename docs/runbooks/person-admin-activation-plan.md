# Canonical Person in Admin: production activation plan (AIR-982 S7, prepared offline, not a GO)

> **MCP location ([AIR-1093](https://trello.com/c/NECmexXs)):** `person_search_index_operator` is on [`/mcp/ops`](../reference/api/mcp.md#mcpops-operators-and-diagnostics) (connector `IPTV MCP Ops`), not on `/mcp`.

**State (23 December 2026):** steps 1 to 5 are done and the marker is `open` ([evidence](../evidence/d1-migration/air-982-backfill-marker-open-2026-12-23.md)); name search in the Admin UI is not yet verified. The plan and its readbacks "before step 5" below are historical.

Status: **an ordered plan for the owner. Nothing on this page is authorized or executed by merging it.** Every step is its own operation and **requires a separate, operation-specific owner GO** ([ADR 0270](../adr/0270-canonical-person-search-detail-and-owner-editor-in-admin.md) decision 9; [authorization levels](../process/authorization-and-escalation.md)). A GO for one step grants none of the others. Evidence and acceptance matrix: [AIR-982 closeout](../evidence/air-982-closeout-2026-12-22.md). The mechanics of steps 2 to 5 are in [the S3 runbook](person-search-index-backfill.md); this page orders them and does not repeat the statements.

**The code is already deployed.** Every push to `main` runs `wrangler deploy` ([ci.yml](../../.github/workflows/ci.yml), job `Deploy to Cloudflare`), so all merged AIR-982 code is live ([deployment record](../evidence/air-982-closeout-2026-12-22.md#deployment-what-is-live)): the Admin Person read routes and UI, the owner editor and merge commands behind the Person Enrichment scope, and the index writer seam. The deploy applied no schema and changed no flag, scope or marker. Since [PR 1881](https://github.com/vladimino/iptv-watchlist/pull/1881) the snapshot name review answers `409 name_review_snapshot_retired` under authority `canonical`; the preview/confirm editor replaces it.

**Measured on 22 December 2026** (one read-only production D1 read of database `iptv` under the owner's GO, 0 rows written): `canonical_person_authority` is `canonical` (generation 1, updated `2026-12-21T09:20:56Z`); the `person` row of `catalog_enrichment_scope` has `activated` 1, `enabled` 1, `bootstrap_state` `done` (revision 1, updated `2026-12-21T13:59:46.590Z`). So the owner editor, merge and undo routes are live, not `scope_off`; each write still needs an explicit digest-bound confirmation. Nothing else was measured. The first action of every step is a fresh readback on the day.

## Step 0: preconditions read on the day (read only; owner GO for an authorized production read)

Read, never assume: `canonical_person_authority` (mode must be `canonical`, writes route open for the writers), the Film/Person marker (`film_person_authority`: `d1`, `open`), `catalog_enrichment_scope` row `person` (present, `activated`, `enabled`), the schema version, `personSearchIndexSchemaState` (`absent`), the number of Persons. **Stop** on a partial index schema, a legacy authority, or an open owner-review hold. A scope that is no longer on means name and alias review is unavailable; report that to the owner first.

## Step 1: schema apply (**requires separate owner GO**)

* The owner assigned 0092: [`0092_person_search_index.sql`](../../migrations/0092_person_search_index.sql), delivered under the [global D1 schema delivery gate](../process/agent-workflow.md#global-d1-schema-delivery-from-migration-0068), and applied on 22 Dec 2026 ([evidence](../evidence/d1-migration/air-982-0092-apply-2026-12-22.md)). Do not repeat the apply. Command, pins and recovery: [step 1 of the backfill runbook](person-search-index-backfill.md#step-1-schema-apply-owner-go-apply-the-numbered-migration).
* Precondition: step 0 readbacks; `personSearchIndexSchemaState` is `absent`.
* Readback: three tables and both indexes `present` with the staged columns; `person_search_term` and `person_search_sort` hold 0 rows; `person_search_state` holds exactly `(1, 'closed')`; `schema_contract` shows the new version.
* From this moment the Person writers maintain the index unit of every Person they touch, with the marker still `closed`.
* Rollback: drop the three tables and both indexes (a derived, droppable projection); writers return to the legacy path byte for byte; the reader answers `person_search_index_unbuilt`.

## Step 2: backfill dry run (**requires separate owner GO**; authorized read-only production read)

* Run `person_search_index_operator` with `mode: dry_run` ([runbook step 2](person-search-index-backfill.md#step-2-dry-run-owner-go-authorized-read-only-production-read)). The tool is owner-only MCP and inert without a call.
* Precondition: step 1 done and read back.
* Readback: counts only (`examined`, `exact`, `missing`, `stale`, `extra`, `retired`, `unavailable`, `overReferenceBatches`, `pinsStable`), never a name or a term.
* **Stop** on `unavailable > 0`, an unaccepted `overReferenceBatches > 0`, a partial schema, `person_authority_not_canonical`, or a moved pin.
* Rollback: none needed (read only).

## Step 3: backfill apply, per bounded campaign (**requires separate owner GO**)

* Precondition: step 2 clean or accepted by the owner. Each page is planned under fresh pins and each planned batch runs as ONE fenced batch; the cursor advances only over settled Persons.
* Readback: re-planning the page reports every Person `exact`. Idempotent: a settled page plans nothing.
* Rollback: truncate the two derived row tables (`DELETE FROM person_search_term; DELETE FROM person_search_sort;`) and re-plan; the marker stays `closed`.

## Step 4: parity pass (**requires separate owner GO**; the owner may optionally cover it in the GO of step 2 if that GO names it; read only)

* `mode: parity` until `complete: true` ([runbook step 4](person-search-index-backfill.md#step-4-parity-pass-read-only-on-d1-same-go-as-step-2-or-its-own)). Required: `gate.ok` (no range pending or moved, no difference, no never-admitted Person, no stray, authority `canonical`). Writers may run: only moved ranges are walked again; only a hard pin ends the pass.
* Rollback: none (read only); repeat step 3 for the Persons that differ and run step 4 again from the start.

## Step 5: open the readiness marker (**requires separate owner GO**)

* Only after step 4 returned `gate.ok: true`: `mode: open_marker` with that `passId` ([runbook step 5](person-search-index-backfill.md#step-5-open-the-readiness-marker-owner-go-open-the-person-search-readiness-marker)), which settles the pass again and asserts the pins, the global sums and the index structure inside the opening batch.
* Readback: `SELECT state FROM person_search_state WHERE id = 1` is `open`; the reader answers name queries instead of `person_search_index_unbuilt`; a second parity pass is still clean.
* Rollback: `UPDATE person_search_state SET state = 'closed' WHERE id = 1;` (name and browse queries return to the typed `person_search_index_unbuilt` at once; id and key lookups and the card keep working without the index; no unit changes).

## The owner command gate: already on (there is no step 6)

* The name editor, merge and undo routes are gated by the `person` row of `catalog_enrichment_scope`, the same scope as the Person Enrichment lane. It was measured on, so there is nothing to enable: the lane is already enabled, and the question whether to enable it for the editor's sake is moot. A separate gate would be a new delivery.
* Merge and undo are usable before steps 1 to 5. While the index tables are absent the writers skip the index, the merge and undo search-unit bound reports `inert`, and a merge partner is picked by id. After step 1 the bound applies, so the undo of a heavy merge made earlier can be refused with `person_owner_unit_bound`. The backfill builds units from the authority and so covers Persons merged earlier.
* Turning the scope off (through [its own runbook](catalog-enrichment-producer.md)) stops the lane and makes these routes answer `scope_off`; with authority `canonical` that leaves no name and alias review. Recorded decisions stay; a merge is undone only by the exact undo.

## Deploy: not a separate step (there is no step 7 either)

The deploy has already happened with each merge; there is nothing to request or order. The Admin Person read routes (`/api/admin/person-search`, `/api/admin/person-id/...`) have no flag: they are live now and, while the index is absent or the marker is `closed`, name and browse queries answer the typed `person_search_index_unbuilt`; id and key lookups and the card work without the index. Any further merge to `main`, a documentation-only one included, deploys again.

* Readback, part of step 0 (authorized production read): `GET /api/admin/person-search?q=` answers `person_search_index_unbuilt` before step 5; a card opens by id.
* Code rollback: a revert commit on `main`, which CI tests and then deploys. It needs no schema change. The later slices build on the earlier ones, so revert dependants together with what they depend on. Once the index tables exist, reverting the writer seam leaves the units unmaintained: set the marker to `closed` first.

## Ordering note

Deploy comes before every step, so it is not part of the order. Production writers keep their legacy path until the index tables exist (step 1); from then on the deployed writers maintain the units. Steps 1 to 5 run in order; the owner command gate is already on. Each readback above is mandatory before the next GO is requested.

## Not authorized by this page

Schema apply, any production read or write, a backfill run, the marker opening, the Person scope, flags, Scheduled Tasks, Access, sync and cutover each need their own GO. Merging this plan grants none of them; it does trigger the routine deploy of `main`.
