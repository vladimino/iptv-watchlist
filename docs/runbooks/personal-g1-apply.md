# Personal G1: relational schema and Watchlist listing capture as one atomic D1 batch (AIR-900, prepared offline, not admitted, not applied)

**Status: PREPARED OFFLINE, NOT ADMITTED, NOT APPLIED.** Prepared 9 Dec 2026 against a complete version 72 (the registry head at preparation). **No migration number is reserved**: `73` below is a *tentative candidate*; the owner assigns the number in a separate exact approval against the then-actual chain. This document authorizes **no** production operation: no D1 or R2 write, schema apply, capture, producer run, flag, Task, Access change, seed, backfill, import, seal, cutover or retirement. The apply and the capture need one exact owner L3 GO (template in section 11). Basis: [ADR 0246](../adr/0246-personal-facts-are-d1-native-relational-facts-by-film-id.md) sections 6.4, 7.1 and 14 (Accepted), the [Watchlist runbook, listing evidence](watchlist-authority-d1.md#listing-evidence-capture-and-seal-adr-0246-node-i7-staged-and-inert), the 0072 precedent ([runbook](canonical-producer-outcome-provenance-apply.md)) and the [schema delivery gate](../process/agent-workflow.md#global-d1-schema-delivery-from-migration-0068). Scope of the next steps: [AIR-901](https://trello.com/c/w6Tjwflo) (seed, catch-up, seal) is **separate**; AIR-826 is not a prerequisite of G1; AIR-898 is a separate unnumbered package and is **not** a prerequisite (ordering is decided only when numbers are assigned).

## 1. What G1 is

One schema candidate that combines the three accepted staged carriers, **byte for byte**, behind **one** predecessor guard and **one** monotonic `schema_contract` bump, followed by **one** fenced capture of the Watchlist listing evidence, as **one atomic D1 batch**. The schema alone must not be left installed between working publications: with the I7 objects present and the capability row absent, every Watchlist publication refuses `unavailable` by design; the atomic batch makes that state unreachable by this operator.

| Carrier (stays in `migrations/staged/` until admission) | Git blob (pinned, equals main at preparation) | Node |
| --- | --- | --- |
| `personal-facts-relational.sql` | `c8ab8baf3d8689babd82b5e0f9a8462677353d78` | I1 + I4 (AIR-836, AIR-839) |
| `personal-control-relational.sql` | `4d6c6bc53d6524d45be4f50abcc365773ceec60a` (applies after I1: reuses `personal_stage` and `personal_guard`) | I5b (AIR-841) |
| `watchlist-listing-evidence.sql` | `b8e8457b8018df1232c1094204347a2ffb4a718c` | I7 (AIR-844) |

The three blobs are unchanged on current main; no diff to explain. The offline candidate is **generated** for review: [`scripts/personal-g1-candidate.mjs`](../../scripts/personal-g1-candidate.mjs) builds it for a given number (the carriers embedded verbatim, a header, the guard, the bump), so nothing enters the active chain or any apply path before admission. **Production never uses the generator:** the operator sends only the admitted numbered file from the tree, verified against the pins (section 6).

## 2. Pins (tentative number 73, predecessor 72)

| Pin | Value |
| --- | --- |
| Target | D1 `iptv` (UUID checked by the transport), predecessor schema version **72** |
| Candidate SHA-256 / git blob | `a65350a9811c03cf03a3d167f8c721dc5ba54fc594e7b41b74ae352d1bef298a` / `5623962054a8bdd3bd1f2904417e404a4b5b7dca` |
| Statements | **68**: 1 guard `INSERT`, 30 `CREATE TABLE`, 17 `CREATE INDEX` (2 `UNIQUE`), 17 `CREATE TRIGGER`, 2 seed `INSERT` (`personal_guard` id 1, `personal_removal_control` id 1), 1 version `UPDATE`. 56 021 bytes in the file, 38 135 bytes of statements, largest statement 2 362 bytes (D1 limits used by the operator: 2 000 statements, 100 KiB a statement, 8 MiB a batch; none is approached) |
| Objects created | **64 named** (30 tables, 17 indexes, 17 triggers); the reference grows from **724** to **788** definitions |
| Reference (`scripts/d1-migration-window-v72-reference.json`) SHA-256 | `97027231cb3fce64e2fa060b5ce33862cab769a7d28599a17891ee6abe0d62c5` (724 definitions at v72, equal to the 724/724 readback of the 0072 apply of 9 Dec) |
| Manifest SHA-256 | printed by `--status` at the admitted head: it covers the item line (number, file, SHA-256, blob), the reference digest and the SHA-256 of the pinned dependencies `src/watchlist-listing-evidence.js` and `src/watchlist-d1.js` (a changed dependency changes the digest, so the approved digest no longer matches and `apply` refuses with zero writes) |
| Operator (`scripts/personal-g1-window-production.mjs`) SHA-256 | the GO names the digest `--status` prints at the admitted head (it also pins the guard SQL and the capability INSERT built inside the operator) |

**Every pin moves with the number.** The number is in the guard, the bump and the header, so a different number, a moved predecessor or a changed carrier changes the candidate bytes, the reference and the manifest. If the queue changes (another migration lands, AIR-898 is numbered first), re-derive guard, bump, pins and reference against the actual predecessor and re-run the proofs in section 9; never edit pins by hand.

## 3. What it creates and what it does not touch

Creates the objects of the three carriers (see the [schema contract](../reference/data/d1-schema.md)): the Personal stage marker `personal_stage` (**empty**: stages A, B and C stay unopened), the one-row guard `personal_guard` (id 1) and the removal control `personal_removal_control` (id 1, the carrier's initial values), the Film-keyed fact, claim, floor, Diary, control and import tables with their indexes and triggers, and the Watchlist listing objects: `watchlist_listing_evidence` (empty), `watchlist_listing_capability` (**created empty**) and the seal fence trigger `watchlist_listing_seal_fence` on `watchlist_snapshot` (inert until a `sealed` marker, which only AIR-901 writes).

It does **not**: insert a stage row or any Personal authority marker; read, write or move a Film, rating, Diary, control, Watchlist, prediction or R2 row; change a flag, Task, Access, retention or effect; seed evidence; seal. Every existing definition and row is preserved (proved offline, section 9).

## 4. Risk class: elevated

Not compatible-additive in the 0072 sense. Elevated because (a) the seal fence trigger is created **on the live Watchlist promotion path** (`watchlist_snapshot`), inert until sealed but present on a hot table, and (b) the capture boundary: the I7 capability row must exist for publications to work, which is why schema and capture are one atomic batch. There is no global quiet window and no hold: see the interruption analysis in section 7.

## 5. Preflight (all live, read-only, recorded by the Controller immediately before the GO window; nothing here is taken from this document)

1. **Chain and queue.** Registry head, open PRs and the schema queue at the moment of numbering. At preparation: head `0072` ([AIR-727](https://trello.com/c/Cm3N2hHa) Done, applied 9 Dec 2026 15:16:53 Madrid, independent 724/724, evidence #1404); no open PR adds a numbered migration file; `migrations/staged/person-portrait-source.sql` (AIR-898, [card](https://trello.com/c/8cr7NpCI)) and `catalog-enrichment-episode.sql` (AIR-737) are staged and unnumbered. Preceding applied cards AIR-873, AIR-863, AIR-850, AIR-794, AIR-813 and AIR-727 were checked against the registry. **The live schema version and the live drain state were not read in this session** (no authorized live read was performed): both are re-read at admission by `--status` and by the read-only checks below.
2. **Live schema.** `--status` reports `schemaVersion` 72, `chain.verified` true (724 definitions; the one accepted `canonical_producer_chain` alternate may show under `acceptedAlternates`), `facts.objectsPresent` 0.
3. **Rollout floor.** Every serving Worker version and every nonterminal Workflow instance version must be at or after the versions that carry the capability-aware publisher and the ratings slice fence probe (`src/watchlist-d1.js` listing capture, merged 8 Dec 2026 in `f2d9679`; `src/ratings-d1.js` slice fence, `aaa4be6`, #1359). Both are *probed* (absent objects = the legacy effect set), so an older instance that is still running only keeps its legacy behaviour; the Controller records the deployment record (one compatible version at 100 %, no nonterminal Workflow instance on a version older than the floor) as a deployment-record check, not an operator input.
4. **Watchlist.** Marker `d1` / writes `open` at generation G (the generation is pinned in the batch guard); pointer version V (pinned in the batch guard and in the capability row); snapshot id, revision R and `effects_drained_version` recorded; Letterboxd Sync mode and epoch recorded.
5. **Probes of the schema.** The only Worker readers of a G1 object are the dormant I7 capture in `src/watchlist-d1.js` (reads `watchlist_listing_*` only) and the ratings slice fence in `src/ratings-d1.js` (reads `personal_stage` only; on the installed schema it holds no row, so every slice fence passes and legacy ratings writes keep their effect; proved by `tests/personal-g1-candidate.mjs` section 5). No other module, no route and no MCP tool names an object.

## 6. The operation: one atomic batch consuming the admitted file only

**What is sent.** `--apply` reads `migrations/<number>_personal_facts_g1.sql` from the tree, verifies its SHA-256 and git blob against the pins and sends **one** `batch` of: (1) a guard `INSERT INTO schema_contract (id, version, note) SELECT 0, 0, 'refused' WHERE NOT (watchlist_authority is mode d1, writes open, generation G AND watchlist_current.version = V)` that aborts the whole batch through the `id`-CHECK (the pattern of the file's own predecessor guard); (2) the admitted file's 68 statements verbatim (predecessor guard, 64 objects, the two initial rows, the version bump); (3) `INSERT INTO watchlist_listing_capability (id, mode, generation, captured_through, updated_at) VALUES (1, 'capture', 0, V, <stamp>)`. 70 statements. Schema and capture commit together or not at all, so "schema installed, capability empty" cannot arise from this operator, and the pointer pin and the authority generation are asserted **inside the batch**, at the write boundary, not before it. A test proves the inserted row equals what the existing fenced `activateListingCapture` writes. The operator code never reads the generator or `migrations/staged/`; `tests/personal-g1-window.mjs` checks this on the source.

**Refusals before any write (zero writes, proven by byte-identical `sqlite_master` and unchanged version):** no numbered file (`not_admitted`: the repository at preparation), bytes differing from the pins (`file_not_pinned`), a changed dependency pin (`manifest_sha256_mismatch`), wrong operator digest, schema not exactly the verified predecessor, any G1 object present, marker not `d1` (`authority_not_d1`), marker `held` (`authority_held`: another operation owns the marker), generation or pointer differing from the pins, a write between the two reads, a stale preflight.

| Step | Operation | Reads / writes | Stop rule |
| --- | --- | --- | --- |
| 0 | Preflight (section 5) and `--status` at the admitted head | read-only | any pin or state differs from the GO |
| 1 | `personal-g1-window-production.mjs --apply --confirm apply --target iptv --start 72 --through 73 --pointer-version V --watchlist-generation G --manifest-sha256 … --operator-sha256 …` | Time Travel bookmark, final reread, the **one batch**, full readback, bookmark | section 7 |
| 2 | Independent SELECT-only postread (section 8) by the Controller | read-only | any mismatch: stop |
| 3 | Read-only observation of the next natural publication: it captures its members and advances `captured_through`; evidence stays empty until AIR-901 seeds (a publication that changes the list writes evidence rows after the apply: that is expected natural activity, not a failure) | read-only | none needed |

**Why there is no hold.** The earlier revision of this package placed a Watchlist hold (`hold-capture` / `release-capture`) around two batches. Review showed the hold bought little and cost a lot: while `writes='held'` Watchlist readers and the EPG run answer 503 `watchlist_writes_held`, the hold duration is not bounded by the 60-second preflight (separate invocations, full reads, bookmark, readback; a failure leaves the hold in place), the release transition could reopen a publisher on a half-installed schema or lift another operation's hold, and a drained count is not proof that staging rows stay unchanged. With schema and capture in one atomic batch, guarded by the authority generation and the pointer version, the remaining old-writer risk is exactly the one [ADR 0246 7.1](../adr/0246-personal-facts-are-d1-native-relational-facts-by-film-id.md) already specifies: an old-code publication **after** the batch leaves `captured_through` behind the pointer, and **AIR-901 catch-up** closes it before the seal (the old-writer drain of 6.4 belongs to the G3 flip, which is also when a hold would be justified). Both transitions and their tests were removed from this PR; `src/watchlist-cutover.js` is untouched.

**What actually runs concurrently (audit).** Writers of the Watchlist tables are `src/watchlist-d1.js` (publication: a fenced staging insert, then the guarded promotion batch with the pointer CAS and the authority guard; effect completion; the admission ledger), `src/watchlist-discovery-ack.js`, `src/watchlist-mirror.js`, `src/canonical-film-writers.js` / `src/canonical-mutations.js` and the dormant `src/watchlist-bootstrap.js` / `src/watchlist-cutover.js`. All batches of the live paths carry the authority guard (`mode='d1' AND writes='open' AND generation=?`). Not fenced by this operation, and therefore **not compared** after the commit: staging rows (written before the guarded promotion), effects, the ledger, and the pointer's advance by a natural publication. What is compared: the marker, every `*_authority` marker digest, the schema, the chain, the pinned pointer not regressed, and a valid capture (`captured_through` equal to V while the pointer is still the pinned one, at least V otherwise; evidence empty while the pointer is still the pinned one).

## 7. Interruption, outcomes and recovery

There is **no user-visible interruption**: no hold, no 503, no marker write. The batch is one D1 transaction of 70 statements; the operator's own time budget is a measured offline call budget, not a production ETA: two reads with the bookmark between them (the 60-second preflight rule refuses a stale observation), one batch, one readback. A natural publication that commits first moves the pointer and aborts the batch through its guard (clean refusal, retry only from fresh reads and a fresh exact GO).

Only two states are in protocol: **v72 untouched** and **v73 with a valid capability**. Nothing is retried, replayed or repaired by hand; the bookmark is the recovery point, **not** a restore over later natural writes. Code rollback does not revert DDL or the capability row.

| Result | Meaning | Action |
| --- | --- | --- |
| Refused before any write (`not_admitted`, `file_not_pinned`, digests, `authority_held`, `authority_not_d1`, `authority_moved`, `pointer_moved`, `partial_schema`, `predecessor_unverified`, `intervening_write`, `preflight_stale`) | `writeState: none` | read the state, fix the cause, a new invocation only if every pin still holds |
| `statement_failed` (`fileOutcome: not_applied`, `drift` lists what another actor changed: marker, pointer, counts) | a statement, the guard included, was proven rejected and the readback shows v72 with no G1 object: the transaction rolled back whole | read-only diagnosis; a new exact GO with fresh pins |
| `write_uncertain`, `reason: readback_unreadable` or no reply | the batch may or may not have committed | STOP; reconcile read-only with `--status`: v72 = nothing happened; v73 with a valid capability = it committed (`plan.73.decision = already_at_target`); never resend |
| `write_uncertain`, `reason: readback_mismatch` (`problems` lists them: `marker`, `markersDigest`, `pointer_regressed`, `capability:value`, `inert:*`) | the committed state differs from the expected one, or another actor changed the marker or pointer | STOP; read-only reconciliation and escalation; no repair by this operator |
| `schema_without_capture` or `capability_invalid` (from `--status`/`--apply`) | **out of protocol**: v73 without a valid capture. Not produced by the atomic batch; possible only through an out-of-band apply | no operator path adopts or repairs it: the Controller escalates to the owner for a separate, scoped decision (for instance one exact GO for the existing `activateListingCapture` alone), never an automatic apply |
| Committed (`applied: [schema+capture]`) | the readback matched | step 2 independent postread |

**Rollback floor and forward recovery.** After the batch there is no code rollback of the objects. The compatible serving floor is the versions of section 5.3; a publication of an older instance after the apply writes the legacy effect set, leaving `captured_through` behind the pointer until AIR-901's catch-up (a gap refuses `conflict`, never a partial prefix). Recovery is **roll-forward**: AIR-901 catch-up and seal.

## 8. Independent postread (the Controller, SELECT only; allow legitimate natural writes)

```sql
SELECT id, version FROM schema_contract;                                          -- one row: 1, 73
SELECT COUNT(*) FROM sqlite_master WHERE name LIKE 'personal%' OR name LIKE 'watchlist_listing%'; -- the 64 objects (plus implicit autoindexes, which carry no sql)
SELECT stage, state, generation, flip_generation FROM personal_stage;             -- zero rows: stages A/B/C unopened
SELECT id, ok FROM personal_guard;                                                -- 1, 1
SELECT id, rev FROM personal_removal_control;                                     -- 1, 1 (carrier initial values)
SELECT mode, generation, captured_through FROM watchlist_listing_capability;      -- capture, 0, V (or higher captured_through after a natural publication)
SELECT version FROM watchlist_current;                                            -- V, or later after a natural publication
SELECT COUNT(*) FROM watchlist_listing_evidence;                                  -- 0 while the pointer is still V; a natural changed-list publication writes it
SELECT mode, generation, writes FROM watchlist_authority;                         -- d1, G, open: unchanged
```

Plus the full schema contract against the reference (`--status` after the apply: `chain.verified`, no missing, changed or extra definition) and every other `*_authority` marker unchanged (the operator compares their digest). Rows written by other streams during the interval are **not compared** and are reported, never assumed zero. The statement count and DDL cost are **fixture timings, not production measurements**; the production write count of the batch is recorded as a measurement, not as a threshold (Workers Paid baseline; no artificial per-run write ceiling).

## 9. Offline proof (no production database was opened)

| Test | What it proves |
| --- | --- |
| `tests/personal-g1-candidate.mjs` | carrier bytes and pins, one guard and one bump, 68 statements, the two seed rows only; on a populated v72 predecessor every pre-existing definition and row is identical and exactly 64 objects are added; refusals on a wrong predecessor (71), a duplicate, three partial states, a contract without its no-downgrade trigger and a different number; the I7 matrix (absent capability = legacy publication unchanged, objects without a marker = the publisher refuses `unavailable`, stale pointer pin refuses the capture, capture at the pinned pointer, replay refuses, a changed publication captures, a no-change scan writes nothing, an old-code publication leaves a gap that refuses the next publication, no seal); the schema probes of the Worker; the ratings slice fence on the empty `personal_stage`. The fixture is built from 0001..0072 and does not pin the registry head; after carrier retirement it checks the admitted file against the pins |
| `tests/personal-g1-window.mjs` | pins, reference regenerated equal **also from an admitted tree after the carriers are retired**; the operator never reads the generator; the repository (no numbered file) refuses `not_admitted`, wrong bytes refuse `file_not_pinned`, a changed dependency refuses `manifest_sha256_mismatch`, all with zero writes; the exact apply is one 70-statement batch, the marker and pointer untouched, the capability row equal to the helper's, then a natural publisher publishes and captures; interleavings immediately before the batch (hold placed by someone else, generation bumped, authority left `d1`, old-code publication moved the pointer) each abort the batch whole with `drift` reported; lost reply before commit, lost reply after commit (reconciled to `already_at_target`), unreadable readback, readback mismatch, schema-without-capture refused; natural publication between the commit and the readback is not a failure while a foreign hold is; no blind retry; the CLI |
| existing | `personal-facts-writer`, `personal-facts-reader`, `personal-reassignment`, `personal-diary`, `personal-control`, `personal-guards`, `personal-baseline`, `personal-consumers`, `watchlist-listing-evidence`, `watchlist-cutover` (unchanged), `migration-index-docs`, `d1-schema`, plus the migration index, schema governance and build, and the full CI of the PR |

Limitations: scratch SQLite is not D1 (the standin applies a D1-like transactional batch); fixture timings say nothing about production latency; the live schema version, the Watchlist marker and the Letterboxd mode were **not** observed in this session; mixed-version fleet behaviour is reasoned from the probes and the guards, not exercised against a deployed Worker; the atomicity of a 70-statement DDL-plus-insert D1 batch with the id-CHECK guard is the same mechanism the 0072 apply and every earlier window used, but it is not exercised on production D1 here.

## 10. Admission (after the owner assigns a number; not before)

1. Re-check head, open PRs, queue and the preceding applied cards; confirm predecessor `N-1` is applied and read live.
2. Generate the numbered file with the owner-assigned number from the carriers, commit it as `migrations/NNNN_personal_facts_g1_candidate.sql` (or the name the pins use), and in the **same** PR delete the three staged carriers and, with them, the generator-based assertions of `tests/personal-g1-candidate.mjs` (it already switches to checking the admitted file against the pins when the carriers are gone); update `migrations/README.md` (never "applied" before the apply), the [schema contract](../reference/data/d1-schema.md), this runbook, the operator constants (`G1_NUMBER`, `G1_BASE`, `G1_ITEM` file, SHA-256 and blob), regenerate the reference (`node scripts/d1-migration-window-reference.mjs --v72`; it reads the admitted file once present) and re-run the tests: they do not pin the registry head, so later unrelated numbered migrations keep the fixtures valid.
3. Independent review of the exact head, exact-head CI, merge, all post-merge `Test and build` shards and `Deploy to Cloudflare` SUCCESS (deploy applies nothing), then the separate execution handoff and the apply under the GO.
4. Afterwards: the independently verified readback, an evidence PR, the registry (applied date, evidence link) and Trello.

## 11. GO template (the owner's exact approval, copied by the Controller; every value from the admitted head and the live preflight)

```
Operation: AIR-900 G1 on D1 iptv (UUID checked by the transport): one atomic batch = batch guard + admitted migrations/NNNN_… (68 statements, 64 objects) + capability INSERT (capture, generation 0, captured_through V).
Predecessor: schema 72 verified live (724/724). Number assigned by the owner: NNNN.
Pins: admitted file SHA-256 …, blob …; reference …; manifest …(includes the dependency pins); operator …; carrier blobs as in section 1.
Watchlist: d1/open generation G, pointer version V (both pinned inside the batch guard); rollout floor recorded: …
Authorizes: exactly the one --apply above, once. Does not authorize: any hold or 503, seed, catch-up, seal (AIR-901), any Personal marker or stage, flag, Task, Access, R2 write, a retry or replay after an uncertain result, a capture-only or repair operation, restore.
```

## 12. Open choices for the owner (reported before the GO)

1. **Old-writer exclusion.** Not provided at G1 by design (section 6): an old-code publication after the batch is repaired by AIR-901 catch-up before the seal, as ADR 0246 7.1 specifies. If the owner wants G1 itself drained, that needs a **separate, designed** Watchlist hold step with its own release conditions (the available transitions are rollback- and bootstrap-shaped), at the price of 503 for readers and the EPG run for the hold's duration; it is not implemented here.
2. **Number and order against AIR-898.** Assigned by the owner; this package neither reserves nor depends on it.
