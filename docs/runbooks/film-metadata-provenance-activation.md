# Film metadata provenance: activation (`off → enforce`) and hold (`enforce → hold`)

> **MCP location ([AIR-1093](https://trello.com/c/NECmexXs)):** `epg_pipeline_status` is on [`/mcp/ops`](../reference/api/mcp.md#mcpops-operators-and-diagnostics) (connector `IPTV MCP Ops`), not on `/mcp`.

[AIR-636](https://trello.com/c/0jJADYxg) (card PVE) · [ADR 0214](../adr/0214-film-metadata-per-field-provenance.md) decisions 11, 13 and 15 · language policy [ADR 0224](../adr/0224-russian-first-catalog-metadata.md).

**Nothing on this page authorizes a production operation.** Each transition is an owner L3 production operation with its own GO and readback ([authorization](../process/authorization-and-escalation.md)). This page is a contract, not a status: read the present mode, revision, deployment and instance state live. This runbook implements the accepted ADR 0214 decision 15 and adds no policy, writer, flag, Task or control infrastructure. If a required condition cannot be established, **stop the activation, name the exact gap, and let every other branch, PR, review and unrelated operation continue**; a change to the accepted drain criterion itself is a narrow owner decision, never a silent relaxation.

## What the control is

One durable row, `film_metadata_provenance_control(id = 1, mode, revision, updated_at, updated_by)`, created by migration `0049` at `off`. Triggers (`film_metadata_provenance_one_way`, `film_metadata_provenance_transition`) allow only `off → enforce`, `enforce → hold` and `hold → enforce`, each raising `revision` by exactly one; `off` is unreachable afterwards. There is no operator script and no flag; the mode is not in the feature-flag registry. A transition is one `UPDATE` of this row, guarded by its current mode and revision.

## 1. The drain rule (ADR 0214 decision 15, as amended on 28 November 2026)

ADR 0214 decision 15 requires a drain before the flip: no Workflow instance or producer unit of an older version still running, no unsettled receipt planned by an older version, and a deployed version that has stood at 100 % for longer than the longest unit or Workflow step bound (the [ADR 0207](../adr/0207-letterboxd-admissions-coordinated-in-d1-only.md) A2 drain; the inventory and compatible-deployment technique is [ADR 0189](../adr/0189-h0-checks-compatible-deployment-not-version-equality.md) and the [EPG checkpoint runbook](epg-checkpoint-d1.md)). "Older" means code that predates the writer rule: a pre-PV1 or schema-absent batch is harmless (invalidation triggers make its changed values `unknown`, lock triggers stop it at pins), but it must not be left in flight.

**The accepted interval rule (option B, [owner decision recorded 28 Nov 2026](https://github.com/vladimino/iptv-watchlist/pull/1067#issuecomment-7235886540); [ADR 0214 amendment](../adr/0214-film-metadata-per-field-provenance.md#amendment-the-pve-drain-interval-air-636-28-november-2026)).** The clock is a **continuous interval of proven compatible deployments**, not one exact version: every deployment from `T0` to the final pin is a single version at 100 % that is proven compatible, and `T0` is the `created_on` of the earliest deployment of that unbroken run. A proven compatible deployment does **not** restart the clock; an incompatible, unproved or split-traffic deployment breaks continuity and `T0` restarts at the next proven one. The interval `now - T0` must be longer than `B` (below). **Once the interval and the inventory are satisfied, no further wait is added**: `B` measures the interval, it is not an extra delay after the final pin and it is not applied to HTTP requests. The **final pin** is separate: the GO names one exact deployment and control revision; a later deployment, even a proven compatible one that keeps `T0`, is a new pin and a replan (never an ambiguous permission to use either version).

**Proven compatible, by the actual contract and not ancestry alone.** The deployed commit contains PV1 `d5a1fe0` ([AIR-631](https://trello.com/c/i8td3wu0), #1039), PV3 `855d68e` ([AIR-634](https://trello.com/c/tznjf1v6), #1047), PV2 `4ce0074` ([AIR-633](https://trello.com/c/z6MFlDvW), #1048) and the language-aware writer `2b13828` (AIR-693, #1051; migration `0053` is applied and ADR 0224 is the current contract), by `git merge-base --is-ancestor <commit> <deployed commit>`; **and** the writer still asserts the control row at commit: `git grep -n "film_metadata_provenance_control WHERE id=1 AND mode=? AND revision=?" <commit> -- src/canonical-film-writers.js src/canonical-mutations.js` returns one hit in each file; **and** the guard files are unchanged between consecutive deployments of the interval, `git diff <previous deployed commit> <commit> -- src/canonical-film-writers.js src/canonical-mutations.js src/film-metadata-provenance.js src/catalog-enrichment-units.js src/catalog-enrichment-producer.js src/admin/film-metadata-route.js migrations/0049_film_metadata_provenance.sql migrations/0053_provenance_other_language.sql` (a later commit that changes or reverts a guard is reviewed by the owner before the deployment counts as compatible; until then it breaks continuity).

### Deriving the wall-time bound `B`

Use wall time, never CPU time or an observed successful duration. The writers that reach `writeFilmFacts` (and so write `film_metadata`), their entry points and the bounds that the code and the platform actually impose:

> Since AIR-821 the `metadata` sync stage and `POST /api/sync/metadata` no longer exist; rows below that name them are historical.

| Writer path | Entry point | Bound used |
| --- | --- | --- |
| EPG metadata sync (`metadata_sync`, producer adapters, localization projection) | `iptv-epg` Workflow, `EpgOrchestration.run` `step.do` (`src/epg-orchestration.js`), `metadataSyncStep` (`src/worker.js`); also the hourly cron `scheduled` handler | no `step.do` config in the repo, so the platform default applies: per attempt **timeout 10 min**, 5 retries, 10 s delay, exponential backoff ([Cloudflare: Sleeping and retrying](https://developers.cloudflare.com/workflows/build/sleeping-and-retrying/), recorded in [the M1 limits evidence](../evidence/d1-migration/air-374-m1-workflow-limits-2026-11-14.md)). A cron invocation is bounded at 15 min of wall time ([ADR 0219](../adr/0219-discovery-film-enrichment-and-refresh.md)) |
| EPG Producer (`film_facts`, dictionary units) | `iptv-producer` Workflow, `runProducerWorkflow`, `work` step (`src/canonical-producer-workflow.js`) | the same default step config. In code: chain lease `CHAIN_LEASE_MS` 300 s plus `CHAIN_BOUNDARY_MARGIN_MS` 15 s, slice deadline `CHAIN_SLICE_DEADLINE_MS` 270 s (`src/canonical-producer-fence.js`), and a re-run `work` step stops the chain (`producer_work_replayed`) instead of redoing work |
| C1 Catalog Enrichment | `iptv-catalog-enrichment` Workflow, `drain-<round>` steps (`src/catalog-enrichment-workflow.js`, `catalog-enrichment-units.js`) | the same default step config; a write needs a live lease `LEASE_TTL_MS` 300 s (`src/catalog-enrichment-store.js`) and the control generation. Waits (`waitForEvent`, up to `MAX_WAIT_MS` 24 h) are parked, not writing |
| EPG metadata sync through HTTP or MCP (`epg_sync_step`) | `POST /api/sync/metadata` (`src/worker.js` `syncStep`), through `postSync` with caller `http` | **No Workflow arithmetic applies and Cloudflare does not hard-bound the duration of an HTTP request.** The path is fenced instead: `EpgOrchestration.externalGate` reads the live orchestration mode from `epg_orchestration_document` (key `mode`). In mode `cloudflare` it answers HTTP 409 `external_writer_fenced` and writes nothing; in `switching` it answers `switch_in_progress`; otherwise the step takes the durable step lease (key `lease`, `LEASE_MS` 300 s) and holds it until it ends (`beginExternalStep` / `endStep`), so a live lease is the proof of a step in flight. At commit, the batch asserts the control row's mode and revision (`src/canonical-film-writers.js`, `src/canonical-mutations.js`), so a request of compatible code that planned under `off` fails after the flip and replans; a request of code older than PV1 can still commit and is harmless by the triggers, but must not be left in flight |
| Owner route | HTTP `/api/admin/films/<id>/metadata` (`src/admin/film-metadata-route.js`) | one request, one batch; no repository constant and no hard Cloudflare bound. It asserts the control row at commit like the other writers. The owner states that no owner request or operation is in flight (see section 3); that statement is an owner attestation, not a system proof |

The bound of one Workflow step including every retry, from the documented default, is **`B = 6 attempts × 600 s + (10 + 20 + 40 + 80 + 160) s = 3,910 s` (about 65 min 10 s)**. The cron bound (900 s) and the lease bounds (315 s) are smaller, so `B = 3,910 s`. This is the platform default recorded in the repository; the Cloudflare limits page also says a step has "unlimited wall time" subject to CPU, so the configured default timeout is the only wall-time bound and it is **not enforced by repository code**. `B` measures the length of the continuous interval; it is not an extra wait and it is not applied to HTTP requests (see the HTTP row). Therefore the time bound is never used alone: it is paired with the instance inventory below, which proves directly that nothing old is running. **Gap rule:** if the deployed Workflow classes pass a `step.do` configuration (they did not at the last read) the bound is recomputed from it; if the platform default cannot be confirmed against the current Cloudflare page on the day, or the inventory cannot be read in full, activation stops there.

### The earliest eligible flip

1. List `GET /accounts/{id}/workers/scripts/iptv/deployments` (read-only) and take each deployment's **`created_on`** (the start of its 100 % traffic; not the version's creation time). The candidate final pin is the newest deployment, and only if it is a single version at 100 % (a rollout in progress is not eligible).
2. Tie each deployment to a commit: the CI/CD push run on `main` whose `Deploy to Cloudflare` job produced it (completion within the same minute; the job log is expected to show the Version ID). A deployment that cannot be tied to a commit this way is **unproved** and breaks continuity.
3. Walk back from the newest deployment applying the compatibility proof of section 1 to each; stop at the first deployment that is not proven. `T0` is the `created_on` of the earliest deployment of the unbroken run.
4. **Eligible when `now - T0 > B` and the inventory below is empty.** No further wait is added once both hold. If the interval is shorter than `B`, the earliest time is `T0 + B`; a proven compatible deployment in between does not move it.
5. Only the final recheck of section 3 can make the flip eligible; this calculation is a forecast.

Normal development, merges and deployments of compatible code continue; there is no deployment freeze, no new Task and no forced Workflow rollover. Only the short no-deploy window of section 3 is coordinated.

### The instance and unit inventory (read-only)

Run after the calculation, for the writer Workflows `iptv-epg`, `iptv-producer` and `iptv-catalog-enrichment` (and, for completeness, read the other three, `iptv-discovery`, `iptv-letterboxd` and `iptv-prediction-start`: no writer path to `film_metadata` was found in them, and any non-zero count there is recorded, not ignored):

- `GET /accounts/{id}/workflows/<name>/instances?status=<status>&per_page=100` for each nonterminal status of the repository technique, **`queued`, `running`, `waiting`, `paused`, `waitingForPause`, `rollingBack`**, every page until `result_info` says all were read, summing `total_count`. A step in retry backoff is expected to belong to an instance in one of these statuses; if an instance is seen in a step retry under any other status, that is a stop. Terminal `complete`, `errored` and `terminated` instances are history. Any other status returned by the API is a stop, recorded verbatim.
- Every instance found is described (`.../instances/<id>`). **Any nonterminal instance blocks the flip, whatever its start time**: an instance start timestamp is not proof of the version that runs its steps, so the listing is a direct zero-count check and not a version inference. **Do not terminate, restart, roll over or force anything**, and do not create a Task.
- Older units and receipts: `SELECT count(*) FROM canonical_write_receipt WHERE state IN ('pending','failed','unknown')` is 0 (`applied` and `abandoned` are settled); the newest `canonical_producer_chain` rows are `owner_state = 'complete'` with an expired lease (`lease_expires_at` in the past), and `canonical_producer_run` rows that are not `passed` are explained; C1: `catalog_enrichment_control` (no row means not activated and no C1 unit can exist) and, if it exists, the newest tick and an unexpired `lease_until`; the discovery and EPG statuses from `epg_pipeline_status`.
- **A terminal control row is not proof of no live instance.** The inventory is; record both separately.
- **Orchestration and projector checks (concrete).** `SELECT key, revision, body FROM epg_orchestration_document WHERE key IN ('mode', 'lease')`: `mode` is `cloudflare` (so the HTTP/MCP metadata path is fenced) and `lease` is `released: true` or its `expiresAt` is in the past. Any other value, or a row that cannot be read or parsed, is a stop.
- **Invocation coverage fails closed.** Worker logs (the `cloudflare-observability-read` skill, read-only) may be read for context, but **absence in logs is never claimed as proof** (logs may lack version metadata and are retained for a limited time). The proof of no in-flight writer is the combination of the instance inventory at zero, the released or expired leases, the `cloudflare` orchestration mode, and clean receipts. If any of these cannot be read in full, or the owner cannot attest that no owner route request or operation is in flight, the answer is **not established** and the activation stops there, with the gap named.

## 2. Static preflight (read-only, with expected values)

All by `SELECT`. Record each value.

1. **Schema.** `SELECT id, version FROM schema_contract` returns `1` and a version at least `53`; the five tables exist: `film_metadata_field`, `film_metadata_history`, `film_metadata_owner_command`, `film_metadata_owner_release`, `film_metadata_provenance_control`.
2. **Migration 0053 constraints.** `SELECT instr(sql, 'length(language) = 2') > 0 FROM sqlite_master WHERE name = 'film_metadata_field'` is `1` and `instr(sql, 'language IN (''ru'', ''en'')') > 0` is `0`; for `film_metadata_history` both `instr(sql, 'length(old_language) = 2') > 0` and `instr(sql, 'length(new_language) = 2') > 0` are `1`. Version 49 alone is not enough.
3. **Control row.** exactly one row, `mode = 'off'`; record `revision` (`R`), `updated_at` and `updated_by`.
4. **Release rows.** `SELECT count(*) FROM film_metadata_owner_release` is `0`.
5. **Authority marker and leases.** The Film/Person marker is the `film_person_authority` row: `SELECT mode, cutover, generation FROM film_person_authority` is `d1`, `open` and a generation that the GO records. The ADR 0211 control generation is `catalog_enrichment_control.generation` (no row: C1 not activated). The Producer chain lease is `canonical_producer_chain.lease_expires_at` with `owner_state`. Also read whether any owner operation is recorded as running; what is **not** read is stated in the dated evidence as not verified, not implied.
6. **Baseline for acceptance.** `SELECT count(*) …` of `film_metadata_field`, `film_metadata_history`, `film_metadata_owner_command` and the newest `canonical_write_receipt.updated_at`, to be compared after the flip.

## 3. The GO and the final pinned recheck

The owner GO names: the control `revision` `R`, the **final pinned deployment (version id, deployed commit and its `created_on`)**, `T0` and the interval length, the authority generation, the operator token of section 4, and the link to the dated preflight evidence. A GO that does not name them is not a GO for this operation.

**After the GO and immediately before the statement**, repeat on live state: the deployment list (the pinned version is still the single 100 % version, **exactly the one named in the GO**; a newer deployment of any kind is a new pin and a replan, and if it is proven compatible `T0` is kept), the interval `now - T0 > B`, schema and 0053 constraints, control `off`/`R`, release rows 0, the authority marker and generation equal to the GO, the orchestration, lease and projector checks, the six-status inventory at 0 for the writer Workflows, receipts clean, and **no CI/CD run on `main` whose `Deploy to Cloudflare` job is queued or in progress** (`actions_list`). Already-running deployment jobs are part of the window: wait for them to finish and re-pin, do not race them. **A changed pin, a new or in-progress deployment, a split-traffic or unproved deployment, or an interval of `B` or less means stop and replan**, not a retry of the statement. The control revision CAS protects only the control row; it does not replace this recheck.

**The no-deploy and no-conflict window** runs from that recheck to the readback and is released the moment the readback succeeds or the operation is abandoned. During it the Delivery Controller starts no deployment and merges nothing that would deploy, and no owner operation on Film metadata, the Film/Person marker is started. Everything else continues. The window is minutes, not a freeze of normal tasks.

## 4. The flip (one statement)

The only statement permitted:

```sql
UPDATE film_metadata_provenance_control
SET mode = 'enforce', revision = revision + 1, updated_at = :now, updated_by = :operator
WHERE id = 1 AND mode = 'off' AND revision = :R;
```

- **Zero rows changed** (`changes = 0`) and the row still `off` at `R`: the guard refused it; nothing was written; stop and replan.
- **One row changed** and the readback shows `mode = 'enforce'`, `revision = R + 1`, `updated_by = :operator`: committed.
- **An error, a timeout or no response:** the outcome is unknown. **Read the row before anything else.** `off` at `R` means not applied. `enforce` at `R + 1` with exactly the `updated_by` token and `updated_at` that the GO named means this statement applied. `enforce` at `R + 1` with a different token or time was written by something else: stop, claim nothing, and tell the owner. There is **no blind retry**.
- **The operator token.** `:operator` is one unique string fixed in the GO (the Controller's record of the GO and the time, for example `air636-pve:<GO record id>:<UTC time>`) and `:now` is the one UTC time named with it; the readback compares both exactly.

**Independent readback**, by a second read after the first: the control row as above; `film_metadata_owner_release` is empty; `film_metadata_field`, `film_metadata_history` and `film_metadata_owner_command` differ from the baseline only by rows whose timestamps are after the flip (none are backfilled, so the immediate counts are the baseline); `film_person_authority` and the schema version are unchanged; flags and Scheduled Tasks are unchanged. Only this one statement is written: no other table's baseline moved because of it.

## 5. Natural acceptance, attributable to this activation (card state `Верификация`)

Do not run a production writer, fetch, refresh, owner write or monitoring job to produce evidence. The evidence is a **bounded post-flip readback** against the flip time `Tf` and revision `R + 1`, by read-only `SELECT`s over the existing tables, with each criterion classed as one of: **observed** (an actual natural case), **fixture guarantee** (proven by offline tests only, not by production), **no natural opportunity yet**, or **coverage missing**. A criterion with no natural case stays unproven in `Верификация`; it is never inferred from a zero.

- **Settings endpoint is corroboration, not proof.** `GET /api/admin/settings` `provenance` is a retained aggregate of the newest 500 finished or stopped C1 ticks (`src/admin/settings.js`); it skips ticks without valid provenance counts, is capped, and cannot say which counts happened after `Tf`. `runsWithCounts` below `finishedRunsSummed`, `capped`, `olderRunsNotSummed` or `unavailable` means incomplete coverage, not zero.
- **History** (`film_metadata_history WHERE at >= :Tf`): `replaced`, `cleared`, `owner_*` rows by `reason`, `new_source`, and `old_language` → `new_language` (a `ru` replacing an `en`, observed per row with its `write_key`).
- **Fields** (`film_metadata_field WHERE updated_at >= :Tf`): fills and adoptions by `source`, `tier`, `agreement`, `language`, `origin`; `written_revision` and `write_key` tie a row to a batch.
- **Receipts and ticks:** `canonical_write_receipt` rows created after `Tf` and, when C1 is active, `catalog_enrichment_tick` rows started after `Tf` (their `counts_json.provenance` carries the refusals, `language_kept` and conflicts that leave no history row; durable history records only changes).
- **EPG callers are undeclared (decision: unknown).** Witness: an applied EPG `film_facts` unit after `Tf` (`canonical_producer_run`, `canonical_producer_unit_result`) that changed a field value leaves that field with no field row (reads `unknown`); it does not become attributed.
- **C1 fallback fills blanks only; Russian or owner value kept against an English fallback** ([ADR 0224](../adr/0224-russian-first-catalog-metadata.md)): witnessed by tick counts (`language_kept`, `source_absent`, `superseded_kept`) and history language transitions of a real C1 write.
- **No overwrite of an `owner` pin:** needs both a pin (`tier = 'owner'`) and a conflicting automatic attempt after `Tf`. A zero overwrite count with no pin or no conflicting attempt is **no natural opportunity**, not proof; the trigger guarantees are fixtures.
- If C1 is not activated or has no natural traffic yet, that is **not** an activation blocker: keep the C1 criteria in `Верификация` until the ordinary event after C2 ([AIR-607](https://trello.com/c/Daq02gYy)), and do not create it.

## 6. Hold and rollback (separate owner GO)

`enforce → hold` stops every automatic replacement and clear at once, without a code revert; in-flight replacement batches fail on the control revision and replan as fills:

```sql
UPDATE film_metadata_provenance_control
SET mode = 'hold', revision = revision + 1, updated_at = :now, updated_by = :operator
WHERE id = 1 AND mode = 'enforce' AND revision = :R;
```

The same outcome classes and no-blind-retry rule apply. `hold` preserves values, history and pins, and still permits **fills and adoptions**; it permits no automatic replacement or clear. Owner commands stay available under their own authorization; a manual correction of one field is a separate owner action (`revert` for the same identity, `set` for any identity). `hold → enforce` is the same statement with the modes swapped. There is no bulk rollback; a code revert past PV1 is not a rollback but an owner L3 operation with its own plan. The periodic refresh policy (PVT) and per-field EPG lineage (PV4) are separate owner decisions.
