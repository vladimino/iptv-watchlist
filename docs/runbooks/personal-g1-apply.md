# Personal G1: relational schema and Watchlist listing capture as one drained operation (AIR-900, prepared offline, not admitted, not applied)

**Status: PREPARED OFFLINE, NOT ADMITTED, NOT APPLIED.** Prepared 9 Dec 2026 against a complete version 72 (the registry head at preparation). **No migration number is reserved**: `73` below is a *tentative candidate*; the owner assigns the number in a separate exact approval against the then-actual chain. This document authorizes **no** production operation: no D1 or R2 write, schema apply, capture, hold, producer run, flag, Task, Access change, seed, backfill, import, seal, cutover or retirement. The apply and the capture need one exact owner L3 GO (template in section 11). Basis: [ADR 0246](../adr/0246-personal-facts-are-d1-native-relational-facts-by-film-id.md) sections 6.4, 7.1 and 14 (Accepted), the [Watchlist runbook, listing evidence](watchlist-authority-d1.md#listing-evidence-capture-and-seal-adr-0246-node-i7-staged-and-inert), the 0072 precedent ([runbook](canonical-producer-outcome-provenance-apply.md)) and the [schema delivery gate](../process/agent-workflow.md#global-d1-schema-delivery-from-migration-0068). Scope of the next steps: [AIR-901](https://trello.com/c/w6Tjwflo) (seed, catch-up, seal) is **separate**; AIR-826 is not a prerequisite of G1; AIR-898 is a separate unnumbered package and is **not** a prerequisite (ordering is decided only when numbers are assigned).

## 1. What G1 is

One schema candidate that combines the three accepted staged carriers, **byte for byte**, behind **one** predecessor guard and **one** monotonic `schema_contract` bump, followed by **one** fenced capture of the Watchlist listing evidence, all inside one drained operation. The schema alone must not be left installed between working publications: with the I7 objects present and the capability row absent, every Watchlist publication refuses `unavailable` by design.

| Carrier (stays in `migrations/staged/` until admission) | Git blob (pinned, equals main at preparation) | Node |
| --- | --- | --- |
| `personal-facts-relational.sql` | `c8ab8baf3d8689babd82b5e0f9a8462677353d78` | I1 + I4 (AIR-836, AIR-839) |
| `personal-control-relational.sql` | `4d6c6bc53d6524d45be4f50abcc365773ceec60a` (applies after I1: reuses `personal_stage` and `personal_guard`) | I5b (AIR-841) |
| `watchlist-listing-evidence.sql` | `b8e8457b8018df1232c1094204347a2ffb4a718c` | I7 (AIR-844) |

The three blobs are unchanged on current main; no diff to explain. The candidate is **generated**, not stored: [`scripts/personal-g1-candidate.mjs`](../../scripts/personal-g1-candidate.mjs) builds it for a given number (the carriers embedded verbatim, a header, the guard, the bump), so nothing enters the active chain, the window operator, `migrationHead()` or any apply path before admission.

## 2. Pins (tentative number 73, predecessor 72)

| Pin | Value |
| --- | --- |
| Target | D1 `iptv` (UUID checked by the transport), predecessor schema version **72** |
| Candidate SHA-256 / git blob | `a65350a9811c03cf03a3d167f8c721dc5ba54fc594e7b41b74ae352d1bef298a` / `5623962054a8bdd3bd1f2904417e404a4b5b7dca` |
| Statements | **68**: 1 guard `INSERT`, 30 `CREATE TABLE`, 17 `CREATE INDEX` (2 `UNIQUE`), 17 `CREATE TRIGGER`, 2 seed `INSERT` (`personal_guard` id 1, `personal_removal_control` id 1), 1 version `UPDATE`. 56 021 bytes in the file, 38 135 bytes of statements, largest statement 2 362 bytes (D1 limits used by the operator: 2 000 statements, 100 KiB a statement, 8 MiB a batch; none is approached) |
| Objects created | **64 named** (30 tables, 17 indexes, 17 triggers); the reference grows from **724** to **788** definitions |
| Reference (`scripts/d1-migration-window-v72-reference.json`) SHA-256 | `97027231cb3fce64e2fa060b5ce33862cab769a7d28599a17891ee6abe0d62c5` (724 definitions at v72, equal to the 724/724 readback of the 0072 apply of 9 Dec) |
| Manifest SHA-256 | `c65f0cdea4894713e68000e585d6f98179018ba740b97511505021f1f93a986c` |
| Operator (`scripts/personal-g1-window-production.mjs`) SHA-256 at preparation | `cdcfaaa58d257fbbbfa478a352b2dd400cfa4e02d1fd6435a5e547f9bcde7c77`; the GO names the digest `--status` prints at the admitted head |

**Every pin moves with the number.** The number is in the guard, the bump and the header, so a different number, a moved predecessor or a changed carrier changes the candidate bytes, the reference and the manifest. If the queue changes (another migration lands, AIR-898 is numbered first), re-derive guard, bump, pins and reference against the actual predecessor and re-run the proofs in section 9; never edit pins by hand.

## 3. What it creates and what it does not touch

Creates the objects of the three carriers (see the [schema contract](../reference/data/d1-schema.md)): the Personal stage marker `personal_stage` (**empty**: stages A, B and C stay unopened), the one-row guard `personal_guard` (id 1) and the removal control `personal_removal_control` (id 1, the carrier's initial values), the Film-keyed fact, claim, floor, Diary, control and import tables with their indexes and triggers, and the Watchlist listing objects: `watchlist_listing_evidence` (empty), `watchlist_listing_capability` (**created empty**) and the seal fence trigger `watchlist_listing_seal_fence` on `watchlist_snapshot` (inert until a `sealed` marker, which only AIR-901 writes).

It does **not**: insert a stage row or any Personal authority marker; read, write or move a Film, rating, Diary, control, Watchlist, prediction or R2 row; change a flag, Task, Access, retention or effect; seed evidence; seal. Every existing definition and row is preserved (proved offline, section 9).

## 4. Risk class: elevated

Not compatible-additive in the 0072 sense. Elevated because (a) the seal fence trigger is created **on the live Watchlist promotion path** (`watchlist_snapshot`), inert until sealed but present on a hot table, and (b) the capture boundary: between the schema batch and the capability row every publication refuses `unavailable`. Both are bounded by the drained interval below. There is no global quiet window and no new fencing mechanism for other domains: only the Watchlist stream is drained.

## 5. Preflight (all live, read-only, recorded by the Controller immediately before the GO window; nothing here is taken from this document)

1. **Chain and queue.** Registry head, open PRs and the schema queue at the moment of numbering. At preparation: head `0072` ([AIR-727](https://trello.com/c/Cm3N2hHa) Done, applied 9 Dec 2026 15:16:53 Madrid, independent 724/724, evidence #1404); no open PR adds a numbered migration file; `migrations/staged/person-portrait-source.sql` (AIR-898, [card](https://trello.com/c/8cr7NpCI)) and `catalog-enrichment-episode.sql` (AIR-737) are staged and unnumbered. Preceding applied cards AIR-873, AIR-863, AIR-850, AIR-794, AIR-813 and AIR-727 were checked against the registry. **The live schema version and the live drain state were not read in this session** (no authorized live read was performed): both are re-read at admission by `--status` and by the read-only checks below.
2. **Live schema.** `--status` reports `schemaVersion` 72, `chain.verified` true (724 definitions; the one accepted `canonical_producer_chain` alternate may show under `acceptedAlternates`), `facts.objectsPresent` 0.
3. **Rollout floor.** Every serving Worker version and every nonterminal Workflow instance version must be at or after the versions that carry the capability-aware publisher and the ratings slice fence probe (`src/watchlist-d1.js` listing capture, merged 8 Dec 2026 in `f2d9679`; `src/ratings-d1.js` slice fence, `aaa4be6`, #1359). Both are *probed* (absent objects = the legacy effect set), so an older instance that is still running only keeps its legacy behaviour; the Controller records the deployment record (one compatible version at 100 %, no nonterminal Workflow instance on a version older than the floor) as a deployment-record check, not an operator input.
4. **Watchlist.** Marker `d1` / writes `open` at generation G; pointer version V, snapshot id, revision R and `effects_drained_version = V`; Letterboxd Sync mode and epoch recorded. Pins for the hold: snapshot id, member count, list SHA-256, V and R.
5. **Probes of the schema.** The only Worker readers of a G1 object are the dormant I7 capture in `src/watchlist-d1.js` (reads `watchlist_listing_*` only) and the ratings slice fence in `src/ratings-d1.js` (reads `personal_stage` only; on the installed schema it holds no row, so every slice fence passes and legacy ratings writes keep their effect; proved by `tests/personal-g1-candidate.mjs` section 5). No other module, no route and no MCP tool names an object.

## 6. The drained interval and the sequence (each step confirmed by the Controller; stop on any mismatch)

**Drain mechanism (the existing fence, no Task or flag change).** The Watchlist authority marker `d1` / `held`: every publication batch carries the guard `mode='d1' AND writes='open' AND generation=?`, so an in-flight batch of any code version aborts and a restarting publisher reads `held` and refuses (`watchlist_writes_held`). The existing rollback-shaped `hold-rollback` (needs EPG liveness and a closed Letterboxd mode) and bootstrap-shaped `release` (pins the version-1 import) cannot be used for the live list, so this package adds the two minimal dormant owner-only transitions **`hold-capture`** and **`release-capture`** to `scripts/watchlist-cutover-production.mjs` / `src/watchlist-cutover.js` (a marker write and nothing else; the pointer and its drained effects are pinned and re-asserted inside the batch; the hold bumps the generation, the release does not). **Impact the owner must accept in the GO:** while the marker is `held`, Watchlist **readers** and the EPG run refuse with the typed 503 `watchlist_writes_held` (see the [marker table](watchlist-authority-d1.md)), so the Watchlist surfaces are unavailable for the interval. The interval is the two reads, the bookmark, one 68-statement batch, one capture batch and the readback: expected seconds, bounded by the operator's 60-second preflight rule.

| Step | Operation | Reads / writes | Stop rule |
| --- | --- | --- | --- |
| 0 | Preflight (section 5), `--status` | read-only | any pin or state differs from the GO |
| 1 | `watchlist-cutover-production.mjs --hold-capture --target iptv --confirm hold-capture --expect-generation G --expect-snapshot-id … --expect-count … --expect-sha256 … --expect-version V --expect-revision R` | one marker write: `d1/open G -> d1/held G+1` | `state_mismatch`, `pin_mismatch`, `effects_pending`; retry only after reading the state |
| 2 | `personal-g1-window-production.mjs --status` | read-only: must report `plan.73.decision = apply` with the hold proven | any other decision |
| 3 | `personal-g1-window-production.mjs --apply --confirm apply --target iptv --start 72 --through 73 --pointer-version V --watchlist-generation G+1 --manifest-sha256 … --operator-sha256 …` | Time Travel bookmark, final reread, **batch 1** (schema), full readback, **batch 2** (the fenced `activateListingCapture`: pointer CAS to V, exact catalogue, no marker before), readback | see section 7 |
| 4 | Independent SELECT-only postread (section 8) by the Controller | read-only | any mismatch: stop, hold stays |
| 5 | `watchlist-cutover-production.mjs --release-capture … --expect-generation G+1 …` (same pins) | one marker write: `d1/held G+1 -> d1/open G+1` | pin mismatch means the pointer moved: reconcile first |
| 6 | Read-only observation: the next natural publication captures its members and advances `captured_through` (a no-change scan writes nothing); evidence stays empty until AIR-901 | read-only | none needed |

The operator refuses at every step before any write unless: the schema is exactly the verified predecessor, **no G1 object exists**, the marker is `d1` / `held` at the pinned generation (drain proof), the pointer is at the pinned version, the manifest and operator digests match, and the two reads around the bookmark show no change of the marker, pointer, retained Watchlist counts or any `*_authority` marker. No flag, Task, Access or R2 write is made; nothing is seeded, sealed or imported; no Personal stage row or marker is created.

## 7. Outcomes and recovery decision tree

Nothing is retried, replayed or repaired by hand. The Time Travel bookmark taken before the first write is the recovery point, **not** a restore over later natural writes. Code rollback does not revert DDL or the capability row.

| Result | Meaning | Action |
| --- | --- | --- |
| Refused before any write (`drain_not_held`, `authority_moved`, `pointer_moved`, `partial_schema`, `predecessor_unverified`, digests, `intervening_write`, `preflight_stale`) | `writeState: none` | read the state, fix the cause, new invocation under the same GO only if all pins still hold; the hold stays until released or a new decision |
| `statement_failed` | the batch was proven rejected and the readback equals the before-state | the hold stays; read-only diagnosis; a new GO or an amended package |
| `write_uncertain` on the schema | reply lost or readback mismatch: the schema **may** be committed; the capture was **not attempted** | STOP, preserve the hold; read the authoritative state (`--status`): at 72 nothing happened; at 73 with objects exact and capability empty, the schema committed and only the capture remains: a **new** exact GO for the capture alone (`activateListingCapture` pinned to the current pointer); anything else is partial: escalate, never replay the file |
| `capture_uncertain`, `captureOutcome: refused_nothing_written` | the schema is committed and the helper refused (pointer moved, marker present, catalogue mismatch) and wrote nothing | the hold stays (the pointer cannot move under it); read the state; capture under a fresh pin and a new exact GO |
| `capture_uncertain`, `captureOutcome: unknown` | the capture reply is lost | read `watchlist_listing_capability` read-only: a row `capture`/0/V means it committed; no row means it did not; do not infer, do not repeat blind |
| Committed (`applied: [schema, capture]`) | the readback matched | step 4 independent postread, then step 5 |

**Rollback floor and forward recovery.** After step 3 there is no code rollback of the objects. The compatible serving floor is the versions of section 5.3; a version older than it that publishes after the release writes the legacy effect set, which leaves `captured_through` behind the pointer until AIR-901's catch-up (a gap refuses `conflict`, never a partial prefix). The recovery is **roll-forward**: AIR-901 catch-up and seal; a restore over later unrelated writes is never done without a separate decision.

## 8. Independent postread (the Controller, SELECT only; allow legitimate natural writes after the release)

```sql
SELECT id, version FROM schema_contract;                                          -- one row: 1, 73
SELECT COUNT(*) FROM sqlite_master WHERE name LIKE 'personal%' OR name LIKE 'watchlist_listing%'; -- the 64 objects (plus implicit autoindexes, which carry no sql)
SELECT stage, state, generation, flip_generation FROM personal_stage;             -- zero rows: stages A/B/C unopened
SELECT id, ok FROM personal_guard;                                                -- 1, 1
SELECT id, rev FROM personal_removal_control;                                     -- 1, 1 (carrier initial values)
SELECT mode, generation, captured_through FROM watchlist_listing_capability;      -- capture, 0, V
SELECT version FROM watchlist_current;                                            -- V at the end of the interval (unchanged by G1)
SELECT COUNT(*) FROM watchlist_listing_evidence;                                  -- 0: no seed
SELECT mode, generation, writes FROM watchlist_authority;                         -- d1, G+1, held until step 5, then d1, G+1, open
```

Plus the full schema contract against the reference (`--status` after the apply: `chain.verified`, no missing, changed or extra definition), the Personal legacy authority and every other `*_authority` marker unchanged (the operator compares their digest before and after), the retained Watchlist row counts unchanged, and **unknown accounting stated explicitly**: rows written by other streams during the interval are not compared and are reported, never assumed zero. The statement count, the DDL and index cost are **fixture timings, not production measurements**; the production write count of the batch is recorded as a measurement, not as a threshold (Workers Paid baseline; no artificial per-run write ceiling).

## 9. Offline proof (no production database was opened)

| Test | What it proves |
| --- | --- |
| `tests/personal-g1-candidate.mjs` | carrier bytes and pins, one guard and one bump, 68 statements, the two seed rows only; on a populated v72 predecessor (Film claims, legacy ratings, Watchlist pointer + three retained snapshots + changes + ledger, an opened Film/Person authority) every pre-existing definition and row is identical and exactly 64 objects are added; refusals on a wrong predecessor (71), a duplicate, three partial states, a contract without its no-downgrade trigger and a different number, each leaving the database identical; the I7 matrix: absent capability = legacy publication unchanged, objects present without a marker = the publisher refuses `unavailable` and promotes nothing, a stale or wrong pointer pin refuses the capture, the capture at the pinned pointer, a replay refuses, a changed publication then captures and advances, a no-change scan writes nothing, an old-code publication leaves a gap that refuses the next publication, no seal; the schema probes of the Worker; the ratings slice fence on the empty `personal_stage` |
| `tests/personal-g1-window.mjs` | the pinned manifest, reference (regenerated equal) and candidate; the drain proof is required; the exact apply (bookmark, two batches, full readback, hold preserved, pointer unchanged, no seed); a replay refuses; every refusal writes nothing; a write between the reads stops it; a statement rejection is `not applied`, a lost reply is `write_uncertain` and the capture is not attempted; a capture refused or lost after the committed schema stops with the hold preserved and is never replayed; the CLI |
| `tests/watchlist-cutover.mjs` | `hold-capture` and `release-capture`: only the marker moves, release does not bump, pin and state mismatches refuse |
| existing | `personal-facts-writer`, `personal-facts-reader`, `personal-reassignment`, `personal-diary`, `personal-control`, `personal-guards`, `personal-baseline`, `personal-consumers`, `watchlist-listing-evidence`, `migration-index-docs`, `d1-schema`, plus the migration index, schema governance and build, and the full CI of the PR |

Limitations: scratch SQLite is not D1 (the standin applies a D1-like transactional batch); fixture timings (about 15 ms for the schema on a populated predecessor) say nothing about production latency or the live write set; the live schema version, the Watchlist marker and the Letterboxd mode were **not** observed in this session; mixed-version fleet behaviour is reasoned from the probes and the guards, not exercised against a deployed Worker.

## 10. Admission (after the owner assigns a number; not before)

1. Re-check head, open PRs, queue and the preceding applied cards; confirm predecessor `N-1` is applied and read live.
2. Generate the numbered file with the owner-assigned number from the carriers, commit it as `migrations/NNNN_personal_facts_g1.sql`, and in the **same** PR delete the three staged carriers (their bytes live in the numbered file), update `migrations/README.md` (never "applied" before the apply), the [schema contract](../reference/data/d1-schema.md), this runbook, the operator constants (`G1_NUMBER`, `G1_BASE`, `G1_ITEM`), the reference (`node scripts/d1-migration-window-reference.mjs --v72 --write`, renamed for the window) and the tests that pin the chain prefix.
3. Independent review of the exact head, exact-head CI, merge, all post-merge `Test and build` shards and `Deploy to Cloudflare` SUCCESS (deploy applies nothing), then the separate execution handoff and the apply under the GO.
4. Afterwards: the independently verified readback, an evidence PR, the registry (applied date, evidence link) and Trello.

## 11. GO template (the owner's exact approval, copied by the Controller; every value from the admitted head and the live preflight)

```
Operation: AIR-900 G1 on D1 iptv (UUID checked by the transport): hold-capture, schema NNNN (68 statements, 64 objects), activateListingCapture, release-capture.
Predecessor: schema 72 verified live (724/724). Number assigned by the owner: NNNN.
Pins: candidate SHA-256 …, blob …; reference …; manifest …; operator …; carrier blobs as in section 1.
Watchlist: d1/open generation G, pointer version V, snapshot …, count …, sha256 …, revision R, effects drained.
Drain: hold-capture (readers 503 watchlist_writes_held for the interval); rollout floor recorded: …
Authorizes: exactly the steps of section 6 once. Does not authorize: seed, catch-up, seal (AIR-901), any Personal marker or stage, flag, Task, Access, R2 write, retry or replay after an uncertain result, restore.
```

## 12. Open choices for the owner (reported before the GO)

1. **Drain choice.** The hold fence makes the interval provably drained but makes Watchlist readers and the EPG run answer 503 for it. The alternative — no marker hold, relying on the in-batch guards and the capture's pointer CAS — keeps readers up and refuses only *publications* (`unavailable`) between the schema and the capture, and an old-code publication that commits in between is repaired by AIR-901 catch-up; it is not drained in the sense of the handoff, so it is **not** what the operator implements. Recommended: the hold, for a few seconds, in a quiet part of the hour.
2. **Number and order against AIR-898.** Assigned by the owner; this package neither reserves nor depends on it.
