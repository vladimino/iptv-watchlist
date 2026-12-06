# D1 migration window v58 to v67 (checkpoints A to E)

**Status:** prepared under [AIR-873](https://trello.com/c/ErCrobvC), the one cross-stream schema delivery task that retires the accumulated numbered chain `0059` to `0067`. **DORMANT: merging this window authorizes nothing.** No file of it is applied, and applying needs the exact owner L3 plan and GO described below. Present production state is read live (`--status`), never from this page.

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

Digest of the ordered files plus `scripts/d1-migration-window-v58-reference.json`: **`d975f9cc10b419f69b748b36548dbb0bb2b7c1f1275cb817f39e5452481d10f6`**. Reference SHA-256: `8d999716baeb49bff9a613e522325162ff1d7820b6eede56d7cd5fe8f04caf32`. `--status` prints both, the operator digest and `filesPinned`. The operator digest changes with every edit of the operator, including the Search compatibility constant below, so the GO names the digests the status prints on the exact head.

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

**No accepted alternate is carried over.** The one-token `canonical_producer_chain` exception of [AIR-603](https://trello.com/c/Ev1PUval)/[AIR-719](https://trello.com/c/ig75hudd) is not assumed for this window. The loader refuses a reference that declares any. If a live `--status` of v58 reports `canonical_producer_chain` as `changed`, the drift must be verified against that live read and accepted by its own owner decision, recorded in the reference generator and in evidence, before any apply. Until then the chain is `predecessor_unverified`.

The reference also lists the staging objects the rebuilds create and remove inside one file (`film_identity_evidence_v61`, `catalog_enrichment_scope_old`, `enrichment_signal_old`): their mere presence means a file was started and is `partial_schema`, never a resume.

## The `0060` Search compatibility gate (a stop, not a decision)

`0060` creates `film_search_term` and `film_search_sort`. The already delivered Search maintenance paths of `src/film-search-index-unit.js` (S3.2b/c, [AIR-808](https://trello.com/c/qLmLUQ4t)) switch themselves on when both tables exist, and there is no maintenance flag. A schema-only apply of `0060` therefore changes runtime behaviour on the deployed code, and partial writer coverage can block Film merges on the foreign key or build an incomplete index. Until either full writer coverage and owner readiness per [ADR 0243](../adr/0243-canonical-film-search-and-read-contract.md) or a really inert compatibility gate is delivered and agreed with the Search coordinator, the constant `V58_SEARCH_COMPAT_GATE` in the operator is `null` and every apply whose target reaches `0060` stops with `search_compat_unconfirmed` **before any write** (so a checkpoint is never left half-way at `v59`). Because `0061` to `0067` follow `0060` in order, none of them can be reached either. Setting the constant is a code change reviewed with the Search coordinator and changes the operator digest. The command line cannot set it.

## Guards and what each file must leave

All of these are read again immediately before each batch and judged at the send boundary. A missing or unreadable fact is `state_unreadable`, never zero.

| Version | Before the batch | After the batch (readback) |
| --- | --- | --- |
| every | verified chain at the actual version; no Producer chain pending or live; no prediction or Discovery lease; no transfer loading; projector idle; no identity import open; no Catalog Enrichment projection lease; outside the hourly tick guard; observation younger than 60 s; `--quiet-until` not expired | one `schema_contract` row at the file's version; the whole schema equals the reference of that version; authority markers, control rows and the large legacy tables unchanged; every table the window created holds no row |
| 59 | none beyond the above | `event_record`, `event_ref`, `event_source`, `event_legacy_key`, `event_assert` empty |
| 60 | the Search compatibility gate | `film_search_term`, `film_search_sort` empty |
| 61 | every identity evidence writer `off` (an absent row is `off`) | ledger rows (about 19,816 on the last live read) and `seq` high-water preserved, aggregate witness equal, `sqlite_sequence` kept |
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

`apply` is the only decision that sends a batch. Everything else stops with nothing sent from that file: `schema_unexpected`, `schema_contract_unexpected`, `start_mismatch`, `target_invalid`, `target_behind`, `already_at_target`, `partial_schema`, `predecessor_unverified`, `search_compat_unconfirmed`, `baseline_not_inert` (naming the fact), `producer_busy`, `prediction_busy`, `discovery_busy`, `discovery_transfer_loading`, `projector_busy`, `import_in_flight`, `enrichment_lease_held`, `enrichment_tick_running`, `identity_writer_not_off`, `producer_not_drained`, `hourly_tick_window`, `preflight_stale`, `quiet_proof_expired`, `intervening_write`, `state_unreadable`, `manifest_sha256_mismatch`, `operator_sha256_mismatch`, `file_not_pinned`, `file_refused`.

`statement_failed` is only a proven statement error whose readback equals the before-state. Anything else, including a lost response or a readback that disagrees, is `write_uncertain`: run `--status`, do not retry. A partial outcome is visible as a version that did not move together with objects that exist (`partial_schema`) and stops the operator; there is no blind resume, only a new `--status` and an owner decision. After a confirmed checkpoint, the next invocation starts from that version.

## What the GO and the acceptance must contain

Not part of this operator, and not granted by this page. Before any write the Controller records: the actual `main` head and the pins above; the operator CI and deploy; a fresh authorized read-only preflight (schema version, authority markers, flags, run and lease state, the serving Worker version); the exact `--status` digests; the per-file external quiet proof with its expiry; the target and the holdpoints; one owner L3 GO that names these exact operations. After each file, the atomic apply and its readback precede the next. Closing the task needs the verified final readback at schema 67, the dated evidence ([evidence index](../evidence/README.md)), the registry and reference delivery, the linked domain checkpoint acceptances and the native prerequisites reconciled. An operator merge alone is not delivery.

## Acceptance matrix

| Step | Pass | Fail |
| --- | --- | --- |
| Pins | File bytes match blob and SHA-256; manifest and operator digests match the GO | `file_not_pinned` or a digest mismatch, nothing sent |
| Chain | Reference of the actual version, no missing, changed or extra object | `predecessor_unverified` or `partial_schema` |
| Gate | `0060` compatibility confirmed, only for targets that reach `0060` | `search_compat_unconfirmed` |
| Baseline | Table above | `baseline_not_inert`, naming the fact |
| Quiet | Every required count is a number and zero; outside the tick; observation younger than 60 s; proof not expired | the named busy reason, `state_unreadable`, `hourly_tick_window`, `preflight_stale`, `quiet_proof_expired` |
| Batch | One batch, version moves, readback holds | `statement_failed` or `write_uncertain` |
| Checkpoint | `--through` is one of 60, 62, 64, 66, 67 | any other target is refused as usage |

## Offline proof

`tests/d1-migration-window-v58.mjs` (core suite) pins the nine files and the regenerated reference, checks every version 58 to 67 as verified, and runs the whole chain through the operator on a populated v58 scratch database at the sizes of the card: about 19,816 ledger rows, 6,034 receipts over 4,984 revisions, 1,060 signals and one scope row, 44 ticks, 22 terminal chains with 3 attempts. It checks every file's before and after image, each guard above with nothing written, the Search gate, a wrong predecessor, a partial schema, a duplicate apply, the intervening write, a refused statement, a lost response and the resume from a confirmed checkpoint. It is offline evidence, not an apply.
