# D1 migration window v58 to v67 (checkpoints A to E)

**Status:** [AIR-873](https://trello.com/c/ErCrobvC), the one cross-stream schema delivery task that retires the accumulated numbered chain `0059` to `0067`. **Applied on 7 Dec 2026 (12:24-12:33 UTC, schema 58 to 67, checkpoints A to E under one owner L3 GO; [evidence](../evidence/d1-migration/air-873-window-v58-apply-2026-12-07.md)).** The operator remains in the repository as the record of the procedure; it does not run in deploy, and a repeat run stops (`already_at_target`). Present production state is read live (`--status`), never from this page.

## What it is

The same operator as the [v38–v54 window](d1-migration-window-v38-v54.md) and the [v56 window](d1-migration-window-v56-v57.md), `scripts/d1-migration-window-production.mjs`, with a third manifest selected by `--window v58`. The older manifests, references and pins are unchanged. Nine unchanged migration files, applied in order, one atomic D1 batch per file, schema only. No renumbering, no skipped file, no held or staged SQL. `0068` and later belong to the [global D1 schema delivery gate](../process/agent-workflow.md#global-d1-schema-delivery-from-migration-0068) and are never part of this manifest.

| Checkpoint | Files | Schema | Source cards |
| --- | --- | --- | --- |
| **A** | `0059_event_record`, `0060_film_search_index` | 58 to 60 | [AIR-794](https://trello.com/c/LJzpZTIT), [AIR-780](https://trello.com/c/YmLKP2pX) |
| **B** | `0061_typed_refusal_ledger`, `0062_event_authority` | 60 to 62 | [AIR-830](https://trello.com/c/kZGWs7Sw), AIR-794 |
| **C** | `0063_receipt_effect_measurement`, `0064_film_predictions_relational` | 62 to 64 | [AIR-726](https://trello.com/c/vohj09bc), [AIR-832](https://trello.com/c/UtZ4IxEJ) |
| **D** | `0065_person_enrichment`, `0066_catalog_enrichment_tick_pending_due` | 64 to 66 | [AIR-761](https://trello.com/c/uQkWCnoP), AIR-794 |
| **E** | `0067_producer_progress_identity_ledger` | 66 to 67 | [AIR-772](https://trello.com/c/zUDQ3UiI) |

The five checkpoints are the legal stops (`--through 60|62|64|66|67`), not five required windows: one GO may name several. Domain implementation and activation cards are not prerequisites as a whole; the concrete merged schema and compatibility artifacts and their confirmed delivery are. A domain card keeps its own remaining criteria and GO, and does not run a second apply.

## Manifest

Digest of the ordered files plus `scripts/d1-migration-window-v58-reference.json`: **`9e08db6e9a3d8e78faf821e78660537c670dfe3ff2fde0bff17a7c64200ae41e`**. Reference SHA-256: `fc57fa14a19b675902aea54e4fac95fbae9b4fb01a0a4b1f313779b88edbf563`. `--status` prints both, the operator digest and `filesPinned`. The operator digest changes with every edit of the operator, including the Search compatibility constant below, so the GO names the digests the status prints on the exact head.

| v | File | Git blob | SHA-256 |
| --- | --- | --- | --- |
| 59 | `0059_event_record.sql` | `d77e6d7d61fd3dc6fd07a046ee68eea770405ef6` | `496ac17003aa8668cf3c54978f485b36f5fe0bb8291bbb099793184cd2757da9` |
| 60 | `0060_film_search_index.sql` | `bf54372e9f9bfc9182d0f0090b00828953e743c7` | `9e766e6e392a11ce685d9391453d96f9717e5a8337e19649b616ec8960a70d37` |
| 61 | `0061_typed_refusal_ledger.sql` | `7e84dcef16ad4f43b22242df7054fe852cd7cb2d` | `4c791c0f86518a0887e2f058d185d814bcd2a9517816ffe420f812237f645b77` |
| 62 | `0062_event_authority.sql` | `4ba9c8a2832e3c354bb57d4043dbc6c74bd9415f` | `863ba23964fe288f73ea8966c7e2d2d23f319c30ac8b8dc4f3409852fc2bbd2b` |
| 63 | `0063_receipt_effect_measurement.sql` | `42245dd717eb39a8746bbaa583c437a6ffefc130` | `ba767d3fedb1468a063fd929fa381194f5ebbe214c2650d442c79d7a26d9f544` |
| 64 | `0064_film_predictions_relational.sql` | `b66d2124735f7238f9f0883760f59b7ec14db9a8` | `13a57911be83460a8fe7ab4dd15672be4efa76094edcb58b6671d188b83782ad` |
| 65 | `0065_person_enrichment.sql` | `05fe49b24a58b6ac62aa387cfa80dfe4dbb8563a` | `a9ac9330e2985abb4a7d4af65b1dd912e8798f48a8f205f2094ec9d221124308` |
| 66 | `0066_catalog_enrichment_tick_pending_due.sql` | `3fe26167de55046a53487d661b31af6db4655e2a` | `951432c46b2b89157fbd018eb3454b8e418649303e84092801998a3641e693c6` |
| 67 | `0067_producer_progress_identity_ledger.sql` | `bd92b7d112e6be3e42f6770ca097ef1e3e1a3abc` | `504c9e292c45d8f4ae7ceae4ac8052aa775a5656901f49e153ff2f203993f22d` |

Existing migration bytes are immutable once applied. A file whose bytes differ from both pins stops the operator before any write (`file_not_pinned`). The shape check (guard statement first, version update last, no `COMMIT`, `PRAGMA`, `ATTACH` and similar) is the shared one; the only statements it is told to admit beyond `CREATE`, `DROP`, `ALTER` and `INSERT` are two, pinned to their exact text and file: the `sqlite_sequence` bookkeeping of the `0061` rebuild and the intrinsic `0067` backfill. Anything else is `file_refused`.

## Commands

```bash
node scripts/d1-migration-window-production.mjs --target iptv --window v58 --status
```

```bash
node scripts/d1-migration-window-production.mjs --target iptv --window v58 --apply --through <60|62|64|66|67> --start <ACTUAL_VERSION> --confirm apply --manifest-sha256 <FROM_STATUS> --operator-sha256 <FROM_STATUS> --quiet-until <UTC_EXPIRY_Z>
```

`--status` is strictly read-only and prints counts and codes only. `--through` must be one of the five checkpoints; any other value is a usage error. `--quiet-until` is required, an ISO 8601 UTC time ending in `Z`: the expiry of the external quiet proof the L3 plan supplies for exactly that invocation. Each file re-checks it at the send boundary.

## What verified means

`scripts/d1-migration-window-v58-reference.json` is the fingerprint of every table, index, trigger and view at versions 58 to 67, generated by `node scripts/d1-migration-window-reference.mjs --v58 --write` from the unchanged files on scratch SQLite; a test requires the committed file to equal the regenerated one. The base is the complete v58 schema, so a predecessor is never certified by its version and names alone.

**The known `canonical_producer_chain` drift is accepted by [owner decision A, 6 Dec 2026, 21:29 Madrid](https://trello.com/c/ErCrobvC#comment-6b15c5bf402bea196424632f) (approval source: [PR comment](https://github.com/vladimino/iptv-watchlist/pull/1319#issuecomment-7464395558)); preserve the exception, do not rebuild the table.** The AIR-603/AIR-719 one-token difference in the CHECK of `updated_at` (`substr(created_at, 11, 1)` where `0023` has `substr(updated_at, 11, 1)`) was confirmed again by a read-only production observation on 6 Dec 2026 (0 of 22 rows violate the canonical condition). The reference therefore carries exactly one prepared alternate for that table: `hash` `68a792a519e37cfe` for versions 58 to 66 (the AIR-603 fingerprint) and `derivedHash` `a26493a21c2a2b71` for 67, the same table after the four `ALTER`s of `0067`. Both are derived by applying the unchanged chain with that one token swapped in `0023` on scratch SQLite, and both are pinned in the operator as well as in the reference, so a reference file cannot add another. The operator accepts the alternate **only** because the owner decision is recorded in `V58_ALTERNATE_DECISION` (a pinned constant; the command line cannot set or clear it, only the offline tests override it): without a decision the drift would be `changed`, the chain `predecessor_unverified`, and `--status` would name it under `knownAlternateUnapproved`. It does not generalize normalization, does not modify applied SQL and does not rebuild the table. Any other difference, in either variant and with the decision recorded, stays `changed`. The decision does not authorize a production write, a control change, the `0060` Search gate or the L3 apply, and does not replace the full live schema comparison and the serving Worker probe, which stay Controller holdpoints. `0023`, every applied migration byte and all older references and manifests are unchanged.

The reference also lists the staging objects the rebuilds create and remove inside one file (`film_identity_evidence_v61`, `catalog_enrichment_scope_old`, `enrichment_signal_old`): their mere presence means a file was started and is `partial_schema`, never a resume.

## The `0060` Search compatibility gate (delivered and pinned; not a GO)

`0060` creates `film_search_term` and `film_search_sort`. The already delivered Search maintenance paths of `src/film-search-index-unit.js` (S3.2b/c, [AIR-808](https://trello.com/c/qLmLUQ4t)) switch themselves on when both tables exist, and there is no maintenance flag. A schema-only apply of `0060` therefore changes runtime behaviour on the deployed code: partial coverage can block Film merges on the foreign key or build an incomplete index. Full writer coverage alone does not keep the index empty through v67 (natural writes would fill it), which is this window's invariant. The narrow inert compatibility solution was delivered separately under AIR-808: [PR #1321](https://github.com/vladimino/iptv-watchlist/pull/1321), merge `990dfcd6561bbc1cf2bd8edbd7bb2b796ed7a97e` (a static default-off dark gate in front of the maintenance paths, the offline override stripped from the production bundle, a real `v59` to `0060` to `v67` regression with an empty index and canonical and receipt parity), post-merge CI/CD 4/4 SUCCESS ([run](https://github.com/vladimino/iptv-watchlist/actions/runs/47811361655)), Worker `iptv` version `f08f8ca7-e14b-4e05-b876-9d7985281eac` serving 100% from 7 Dec 2026 11:40 UTC (Controller acceptance in AIR-873). The constant `V58_SEARCH_COMPAT_GATE` in the operator now pins that delivery as `search-dark-0060:990dfcd6561bbc1cf2bd8edbd7bb2b796ed7a97e`; it is part of the operator digest the GO names, and it is a pin, not a GO. Only the offline tests can supply another value, including an absent gate, through the test-only `gates` parameter by property presence; the command line and the runtime cannot. With no gate every apply whose target reaches `0060` still stops with `search_compat_unconfirmed` **before any write** (so a checkpoint is never left half-way at `v59`), and `0061` to `0067` cannot be reached either. The pin is not proof that old in-flight calls have drained: the fresh serving-version, quiet and drain preflight (including the exclusion of old in-flight work and the next scheduled triggers) is still required before one owner L3 GO covering checkpoints A to E, and a future deploy must keep the dark gate (no bypass). **Historical note (AIR-877 stage 1):** this window was executed once and is closed; the dark gate it pins was later retired (the writers maintain the index unconditionally once the tables exist, schema 0060 being applied), so the pin documents the delivery of that day and the procedure must not be re-run against a pre-0060 database without a new compatibility analysis.

## Guards and what each file must leave

All of these are read again immediately before each batch and judged at the send boundary. A missing or unreadable fact is `state_unreadable`, never zero.

| Version | Before the batch | After the batch (readback) |
| --- | --- | --- |
| every | verified chain at the actual version; no Producer chain pending or live; no prediction or Discovery lease; no transfer loading; projector idle; no identity import open; no Catalog Enrichment projection lease; outside the hourly tick guard; observation younger than 60 s; `--quiet-until` not expired | one `schema_contract` row at the file's version; the whole schema equals the reference of that version; authority markers, control rows and the large legacy tables unchanged; every table the window created holds no row |
| 59 | none beyond the above | `event_record`, `event_ref`, `event_source`, `event_legacy_key`, `event_assert` empty |
| 60 | the Search compatibility gate | `film_search_term`, `film_search_sort` empty |
| 61 | the identity evidence commit witness is empty (no fenced batch in flight). The writers are **not** required to be off: production has `claim_alias_bridge`, `discovery_decision` and `discovery_owner` `on` at generation 2, and the operator never changes a control | ledger rows (about 19,816 on the last live read) and `seq` high-water preserved, aggregate witness equal, `sqlite_sequence` kept; the writer rows, their generations and history, the provenance control and the rated scope untouched; the two `0056` fence triggers recreated byte for byte |
| 62 | none beyond the above | `event_authority` is exactly one row, `r2` generation 0; no import |
| 63 | none beyond the above | receipts (about 6,034) and revisions (about 4,984) unchanged; no `measure_*` column and no revision witness set; `measure_gate` `off` at revision 1 |
| 64 | none beyond the above | relational Predictions tables and profile tables empty; legacy prediction tables untouched |
| 65 | no Catalog Enrichment tick still running | scope and signal rows (about 1,060 signals, one scope row) identical, Person scope row absent, `person_enrichment_state` empty, shared triggers preserved |
| 66 | no Catalog Enrichment tick still running | tick rows (about 44) identical; the index exists |
| 67 | strict drained interval: no Producer chain pending, active or released | exactly the intrinsic backfill: `revision` plus one and `identity_restarts = recovery_attempts` on the chains with attempts, nothing else on any chain row (epoch, lease, owner, state), baseline columns NULL |

The large legacy tables (`film_identity_evidence`, `canonical_write_receipt`, `canonical_revision`) are checked by count, high-water mark and an aggregate witness over several columns, because reading about 20,000 rows through the HTTP API before every file is not sensible. The witness detects a lost, added or altered row, not a swap that keeps every sum. The byte-level evidence is the offline proof of each file and the Time Travel bookmark. Small tables (signals, scope, ticks, chains, the provenance control) use a full-row digest. A preflight image that changes between the first read and the final read of the same file is `intervening_write` and nothing is sent.

## External quiet facts (not provable by this operator)

D1 cannot show a writer that has not yet taken a lease or changed a row, and the GO does not keep one out. The operator adds no pause, no forced drain, no flag and no Task change. The Workflow instances, the Scheduled Tasks, the EPG orchestration documents, an in-flight Watchlist promotion and the deployed Worker version are `unobservable`. The L3 plan must carry, per file or checkpoint, a live preflight with an expiry and a safe stop (a running Workflow instance stops the apply, it is never terminated). Use natural drain (EPG, Discovery, Producer, Catalog Enrichment, ratings, predictions, import, the projector, and the next scheduled triggers) only where a file needs it. `0067` additionally requires the stage-2 Producer code ([AIR-772](https://trello.com/c/zUDQ3UiI), merged in [#1299](https://github.com/vladimino/iptv-watchlist/pull/1299)) to be the serving version through readback: confirm it live before the GO, it is not observable from D1. For `0063`, the separate dormant operator and proof of [#1301](https://github.com/vladimino/iptv-watchlist/pull/1301) are checked for their latest head, review and delivery; the final apply of `0063` is made only here.

## Time Travel bookmarks and recovery

A bookmark is taken before the first write of the invocation, and another before the final reread of each file, reported as `bookmarks.before<version>`. There is no automatic retry, no automatic restore and no rollback: `schema_contract.version` never goes down, and a code rollback does not revert D1. A restore is a separate owner-approved operation. An already verified predecessor stays in place when a later file stops.

## Decisions that stop a write

`apply` is the only decision that sends a batch. Everything else stops with nothing sent from that file: `schema_unexpected`, `schema_contract_unexpected`, `start_mismatch`, `target_invalid`, `target_behind`, `already_at_target`, `partial_schema`, `predecessor_unverified`, `search_compat_unconfirmed`, `baseline_not_inert` (naming the fact), `producer_busy`, `prediction_busy`, `discovery_busy`, `discovery_transfer_loading`, `projector_busy`, `import_in_flight`, `enrichment_lease_held`, `enrichment_tick_running`, `identity_witness_outstanding`, `producer_not_drained`, `hourly_tick_window`, `preflight_stale`, `quiet_proof_expired`, `intervening_write`, and, after a committed and read-back file, `quiet_proof_expired_at_readback`, `hourly_tick_at_readback`, `drain_violated_at_readback`, `state_unreadable`, `manifest_sha256_mismatch`, `operator_sha256_mismatch`, `file_not_pinned`, `file_refused`.

`statement_failed` is only a proven statement error whose readback equals the unchanged predecessor image (for `0067` too: a rejected batch is compared with the image before it, never with the backfill result). Anything else, including a lost response or a readback that disagrees, is `write_uncertain`: run `--status`, do not retry. A partial outcome is visible as a version that did not move together with objects that exist (`partial_schema`) and stops the operator; there is no blind resume, only a new `--status` and an owner decision. After a confirmed checkpoint, the next invocation starts from that version.

## Acceptance after the readback

A file that is committed and read back is not yet an accepted operation. After the readback the operator reads the clock again: if the external quiet proof (`--quiet-until`) has expired, the result is `quiet_proof_expired_at_readback`; for checkpoint E (`0067`, the strict drained interval) a readback that ends inside the hourly tick guard is `hourly_tick_at_readback` and a Producer chain that is pending, active or released at readback is `drain_violated_at_readback`. In each case the file stays reported as `committed` (`fileOutcome: committed`, `writeState: committed`), nothing is retried, restored or rolled back, and the Controller decides. The operator does not assert continuous quiescence from D1 alone.

**Named Controller holdpoints** (printed by `--status` and by every apply result as `controllerHoldpoints`; the operator cannot observe them): after the readback of `0067` the serving Worker must report the stage-2 Producer probe `ledgerSchema: new`, and the drained interval must have held from before the first read until the end of that readback; the per-file external quiet proof must have been valid through the readback; and, for checkpoint A, compatible code that keeps the Film search index empty through v67 must be deployed with old versions excluded.

## What the GO and the acceptance must contain

This list is the record of what the executed window required; the window needs no further GO and is never repeated, and any new operation needs its own plan and GO. Not part of this operator, and not granted by this page. Before any write the Controller records: the actual `main` head and the pins above; the operator CI and deploy; a fresh authorized read-only preflight (schema version, authority markers, flags, run and lease state, the serving Worker version); the exact `--status` digests; the per-file external quiet proof with its expiry; the target and the holdpoints; one owner L3 GO that names these exact operations. After each file, the atomic apply and its readback precede the next. Closing the task needs the verified final readback at schema 67, the dated evidence ([evidence index](../evidence/README.md)), the registry and reference delivery, the linked domain checkpoint acceptances and the native prerequisites reconciled. An operator merge alone is not delivery.

## Acceptance matrix

| Step | Pass | Fail |
| --- | --- | --- |
| Pins | File bytes match blob and SHA-256; manifest and operator digests match the GO | `file_not_pinned` or a digest mismatch, nothing sent |
| Chain | Reference of the actual version, no missing, changed or extra object | `predecessor_unverified` or `partial_schema` |
| Gate | the delivered `0060` compatibility gate is pinned, only for targets that reach `0060` | `search_compat_unconfirmed` (only with no gate, offline) |
| Acceptance | the clock after the readback is inside the proof; for `0067` outside the tick guard and drained; the Controller holdpoints are met | `quiet_proof_expired_at_readback`, `hourly_tick_at_readback`, `drain_violated_at_readback` (the file stays committed) |
| Baseline | Table above | `baseline_not_inert`, naming the fact |
| Quiet | Every required count is a number and zero; outside the tick; observation younger than 60 s; proof not expired | the named busy reason, `state_unreadable`, `hourly_tick_window`, `preflight_stale`, `quiet_proof_expired` |
| Batch | One batch, version moves, readback holds | `statement_failed` or `write_uncertain` |
| Checkpoint | `--through` is one of 60, 62, 64, 66, 67 | any other target is refused as usage |

## Offline proof

`tests/d1-migration-window-v58.mjs` (core suite) pins the nine files and the regenerated reference, checks every version 58 to 67 as verified, and runs the whole chain through the operator on a production-like populated v58 scratch database at the sizes of the card: about 19,816 ledger rows, 6,034 receipts over 4,984 revisions, 1,060 signals and the rated scope active, 44 ticks, 22 terminal chains with 3 attempts, the three identity evidence writers `on` at generation 2 with history, provenance `enforce` at revision 2. It checks every file's before and after image, each guard above with nothing written, the Search gate, a wrong predecessor, a partial schema, a duplicate apply, the intervening write, a refused statement, a lost response and the resume from a confirmed checkpoint. It also runs the complete path over the drifted `canonical_producer_chain` fixture (with the decision recorded, and refused without it, at every version including the derived `0067` DDL), refuses an unknown drift in both variants, checks expiry and the hourly guard at readback on a committed file, and proves the real atomic rollback of `0067` with attempts as `statement_failed`. It is offline evidence, not an apply.
