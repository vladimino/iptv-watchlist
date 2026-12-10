# Watchlist listing evidence: freeze, seed (G2), catch-up and seal (G3) — operator package (AIR-901, prepared offline, nothing run)

**Status: prepared offline; this page authorizes no operation.** The capture capability is installed (G1, migration 0073, [apply evidence](../evidence/d1-migration/air-900-0073-apply-2026-12-10.md)); the seed, catch-up and seal of [ADR 0246](../adr/0246-personal-facts-are-d1-native-relational-facts-by-film-id.md) 7.1 have **not** run. Each write command below is its own exact owner L3 GO, with its own pins, hold point and stop rule; a deploy performs none of them and a code revert changes no data. Before the seal the legacy authority is intact; after it the path is **roll-forward only** (the database fence cannot be removed by a code rollback, and evidence rows are immutable). The states and refusal meanings of the capability are in [Watchlist authority in D1](watchlist-authority-d1.md#listing-evidence-capture-and-seal-adr-0246-node-i7-installed-by-0073-publisher-capture-live-seed-and-seal-not-run); the offline proof is in the [AIR-901 evidence](../evidence/d1-migration/air-901-listing-evidence-offline-2026-12-10.md).

## 1. The package

| Piece | What it is | Writes |
| --- | --- | --- |
| `scripts/watchlist-listing-inventory.mjs` | **Offline freeze** of the legacy Watchlist fact inventory from one frozen, manifest-pinned bundle (the same bundle [`personal-baseline-dry-run`](personal-baseline-dry-run.md) plans over). It uses the one definition in `src/personal-baseline.js` (`planPersonalBaseline(bundle, {legacyInventory: true})`, which is outside the plan digest, so the plan, its digest and its accounting are unchanged). Prints a self-describing file (`watchlist-listing-legacy-inventory/2`) that carries the **complete acceptance set of the freeze**: the legacy facts (`legacyDigest`), the frozen retained and ledger witnesses (`frozen.digest`), the bundle provenance and the counts, bound whole by `inventorySha256`. | none (reads one local file) |
| `scripts/watchlist-listing-evidence-production.mjs` | The owner-only **operator**: `--status` (default, read only), `--seed`, `--catch-up`, `--seal`. It composes the delivered `seedListingEvidence`, `catchUpListingEvidence`, `sealListingEvidence` and `listingParity` of `src/watchlist-listing-evidence.js`; it adds the production transport, the pins, the preflight, the bounds, write tracking and readback verdicts. It is not a second seeder and never calls `activateListingCapture`. | only the named command, in the batches below |

Neither file is imported by the Worker or the build, and the operator runs only from an owner machine with the production D1 credential loaded as in the `iptv-credentials` skill (never printed). The target must be named `--target iptv`; the transport checks the account and the database UUID before any statement.

## 2. What each write command does

| Command | Batches | Idempotent | Moves | Refuses (before any write) |
| --- | --- | --- | --- | --- |
| `--seed` (G2) | several fenced batches (legacy and frozen witness rows in batches of at most 200 rows, then one set-based statement per retained class and phase, then the ledger): create-only, conflict-targeted. **Every** batch, the legacy and frozen ones included, asserts the whole approved envelope inside the batch: the capability row (mode `capture`, the pinned generation and prefix), the pinned pointer version and the pinned authority generation (`d1`, writes `open`); a batch that finds any of them moved aborts whole | yes: a replay keeps the first witness and inserts nothing | evidence rows only; **not** `captured_through` | digest or pin mismatch, moved pointer, generation or authority, held writes, sealed, bounds |
| `--catch-up` (G3) | **one** fenced batch: the retained classes above the prefix, the ledger rows first seen in (prefix, V], and the `captured_through` advance to V | yes for the rows; the CAS on the prefix refuses a second advance | evidence rows and `captured_through` | any pin moved (the authority generation included), nothing to catch up, bounds |
| `--seal` (G3) | **one** fenced batch: parity re-asserted inside the batch, `captured_through` = V, flip to `sealed`, generation + 1, which arms the migration-owned fence | no: a second seal is a read-only no-op (`already_sealed`) | the capability (irreversible) | nonzero keyed parity over the legacy facts, the live classes **and the frozen witnesses**, a lagged prefix, a moved pointer, generation or authority, a missing or different inventory digest, bounds |

Order of witnesses in the seed (timed first, so a real time is kept): legacy facts with their own time, the frozen retained witnesses that carry a snapshot time, still-retained promoted members, usable retained `added`/`removed` changes, the current pointer's members; then untimed: legacy facts with unknown or malformed time (the key is kept with an unknown time and reported as degraded), the frozen untimed retained witnesses, retained witnesses whose snapshot time is outside the evidence shape (recorded unknown, never truncated), and finally the frozen ledger keys and every `watchlist_admission_pending` row of any state with an unknown time. Times are never invented and never taken from the ledger's mutable fields. A key that resolves to neither `letterboxd:<lid>` nor `tmdb:<n>` is excluded with its reason in the accounting. The accounting is **input = seeded + already present (+ excluded with a reason)** over the known durable source keys (the legacy facts, the frozen witnesses and the live retained classes); `seeded` is what the database reports per statement (`SELECT changes()` read from that statement's own position), never the number of rows attempted, and the operator accepts the run only when `result.accounting.reconciled` is true; unobserved prehistory is reported separately and is never an input.

## 3. Freeze (read only)

**3a. Inventory file (offline).** The frozen bundle is produced by the Personal baseline export (owner-gated, [AIR-902](https://trello.com/c/4JlUjOvZ)); this page does not produce it. Given the bundle:

```bash
node scripts/watchlist-listing-inventory.mjs bundle.json > legacy-inventory.json
```

The file records `bundle.manifestId`, `bundle.frozenAt`, `bundle.planDigest` (the plan digest of the frozen bundle), `counts` (input, distinct keys, duplicates inside the input, degraded-time keys, excluded, frozen witnesses, frozen exclusions), the `legacyFacts` with `legacyDigest`, and the `frozen` block: every retained member, change, pointer-member and ledger key the frozen bundle knew **and that the legacy facts do not already witness**, each with the snapshot time the frozen snapshot carried (never invented), with `frozen.digest` and the pinned pointer version of the freeze. The frozen block is derived from the same plan selection (`watchlistSeed` of `planPersonalBaseline`), so one frozen bundle feeds the baseline plan and this inventory and there is no second resolver. The operator recomputes both digests and the counts from the content and refuses a file that disagrees (`inventory_digest_mismatch`, `inventory_counts_mismatch`, `inventory_shape`), and `inventorySha256` over format, provenance, pinned pointer version, both digests and the counts is the single pin of the reviewed file. **Why the frozen block exists:** retention may prune a retained witness between the freeze and the seed, and a live read can then never discover it; the seed inserts every frozen key that is no longer durable live (with its frozen time, or an unknown time), the keyed parity and the seal assert them, and a freeze whose pinned pointer version is ahead of the live pointer is refused (`inventory_ahead_of_live`). The digest is **not** recomputed at the seal from a smaller array: the seal re-presents the digest of the G2 receipt and the same `inventorySha256`.

**3b. Live read-only state.** `--status` reads only (strict `SELECT`s, counts and codes, never a film, member or lid):

```bash
node scripts/watchlist-listing-evidence-production.mjs --target iptv --status --inventory legacy-inventory.json
```

The Controller records, at the moment of numbering: `operatorSha256`, `manifestSha256` and the dependency list (each file by SHA-256), the `inventory` block (`sha256`, `frozenDigest`, bundle provenance, counts, pinned pointer version), `schemaVersion` (73 or higher), `authority` (`d1`, writes `open`, the generation A), the pointer (`version`, `snapshotId`, `revision`, `drained`), the capability (`mode`, `generation`, `capturedThrough`, `pointerVersion`) and `capabilityState`, the evidence counts by `witness_kind` and the unknown-time count, the retained counts (snapshots, members, changes, ledger rows) and, with `--inventory`, the keyed `parity` (the per-class `missing` counts may overlap; they are not a distinct union). Nothing in this document is a live value: the numbers of the day come from this command.

## 4. Exact envelopes (each a separate owner GO)

Every GO names the target `iptv`, the operator digest, the manifest digest, the `legacyDigest`, the `inventorySha256`, the pointer version V, the capability generation G and the authority generation A read in the same preflight, and the hold point that follows. Every write batch re-asserts V, G and A (and the prefix for the catch-up) inside the batch. The digests are the ones `--status` prints at the admitted head; V is a pointer version and moves with every natural publication, so a GO is bound to the V it names (a moved pointer is the typed stop `pointer_moved`, never a silent re-pin).

**G2 seed** (one GO; hold point after it for the Controller's independent readback):

```bash
node scripts/watchlist-listing-evidence-production.mjs --target iptv --seed --confirm seed --inventory legacy-inventory.json --legacy-digest <legacyDigest> --inventory-sha256 <inventorySha256> --manifest-sha256 <manifestSha256> --operator-sha256 <operatorSha256> --pointer-version <V> --generation <G> --authority-generation <A>
```

Expected: `writeState: committed`, `result.accountingProven: true`, `result.accounting` with `reconciled: true` (`inputDistinct = seeded + alreadyPresent`), `result.parity.missing: 0` including `counts.frozen: 0`, `after.evidence.total = before.evidence.total + result.accounting.seeded`, the capability unchanged, the pointer still at V. A pointer that moved before the readback is **not** a pass: it is the typed stop `partial` (`pointer_moved_after_commit`). The **receipt's `legacyDigest` is the pin of the next two GOs.**

**G3 catch-up** (one GO, only when the prefix lags the pointer, for example after an old-code publication):

```bash
node scripts/watchlist-listing-evidence-production.mjs --target iptv --catch-up --confirm catch-up --inventory legacy-inventory.json --legacy-digest <legacyDigest of the G2 receipt> --inventory-sha256 <inventorySha256> --manifest-sha256 <manifestSha256> --operator-sha256 <operatorSha256> --pointer-version <V> --generation <G> --authority-generation <A> --captured-through <prefix>
```

Expected: `after.capability.capturedThrough = V` exactly, `result.accountingProven: true`, `result.parity.ok` with `missing: 0`, and the evidence total advanced by the sum of the proven class counts; any other readback is a stop, not a pass. `nothing_to_catch_up` is not a failure: the prefix already equals V and the seal needs no catch-up.

**G3 seal** (one GO, irreversible):

```bash
node scripts/watchlist-listing-evidence-production.mjs --target iptv --seal --confirm seal --inventory legacy-inventory.json --legacy-digest <legacyDigest of the G2 receipt> --inventory-sha256 <inventorySha256> --manifest-sha256 <manifestSha256> --operator-sha256 <operatorSha256> --pointer-version <V> --generation <G> --authority-generation <A>
```

Expected: `after.capabilityState: sealed` (captured_through equal to the pointer, never `sealed_lagged`), generation G + 1, `capturedThrough >= V`, `result.parity.missing: 0` re-read after the flip, the seven listing objects (the fence trigger included) still exact in the catalogue, the authority marker unchanged. The Controller's independent readback lists the capability, the pointer, the keyed parity (`--status --inventory`) and the catalogue; the sealed read is available only at the pinned generation (`everListed` needs the Stage A flip generation and is not part of this GO). No synthetic old-publisher run is ever made in production: the fence is proven offline on the real schema, and in production only by the natural traffic that follows.

## 5. Stop rules and typed refusals

The operator stops on the first of these and writes nothing unless it says otherwise; nothing is retried or repaired by hand. The D1 transport proves every statement of a batch; a response that does not prove every statement is `write_uncertain`.

| Stop (`reason`) | Meaning | Action |
| --- | --- | --- |
| `manifest_sha256_mismatch`, `operator_sha256_mismatch` | the executable artifact differs from the GO | stop; re-pin at the admitted head |
| `legacy_inventory_required`, `legacy_digest_required`, `legacy_inventory_mismatch`, `inventory_sha256_mismatch`, `inventory_digest_mismatch`, `inventory_counts_mismatch`, `inventory_shape`, `inventory_unreadable` | the frozen inventory or any of its pins is missing, malformed or differs (including its frozen block, counts and bundle provenance) | stop; regenerate the file from the pinned bundle; a different digest is a different GO |
| `inventory_ahead_of_live` | the freeze pins a pointer version above the live pointer (a different database or a future freeze) | stop |
| `schema_unexpected`, `schema_absent` | below 73, or the seven listing objects are not exactly present | stop; reconcile with [AIR-900](https://trello.com/c/0MaKE8EL) read-only |
| `capability_absent`, `capability_invalid` | no marker row, a malformed row or a prefix ahead of the pointer | stop and return to the AIR-900 reconciliation; **never** run `activateListingCapture` here |
| `authority_not_d1`, `authority_held`, `authority_moved` | the Watchlist authority marker is not `d1`, its writes are held, or its generation is not the pinned A | stop |
| `state_incoherent` | the joined capability/pointer read and the separately read pointer disagree: a publication landed between the reads | stop; re-read |
| `pointer_moved`, `generation_moved`, `captured_moved`, `intervening_write` | a publication or another operation moved a pin between the read and the send | stop; re-read; a new GO names the new pin |
| `lagged` (seal) / `nothing_to_catch_up` (catch-up) | the prefix is behind the pointer / already equal | run catch-up first / skip it |
| `sealed`, `already_sealed` | the capability is sealed (a different generation / the replay of this seal) | read-only; `already_sealed` is the reconciliation of a lost seal reply, and is answered only when the sealed state is coherent (captured_through at the pointer and not below the pin) and the keyed parity over the pinned inventory reads complete |
| `sealed_lagged`, `sealed_unverified` | a replay found a sealed capability whose prefix lags the pointer, or whose parity is incomplete or unreadable | read-only; report to the owner, fix forward under a new decision |
| `bounds_exceeded` | a live count or the inventory is above the preflight bound of **any** write command (retained member+change rows 50,000, ledger rows 10,000, distinct legacy keys 25,000, frozen witnesses 25,000) | stop; a bound is the largest size the offline fixture exercised, not a measured D1 limit: raising it is a code change (new operator digest, new envelope) after a larger fixture or a live measurement |
| `preflight_stale`, `unknown_state` | the preflight is older than five minutes, measured before the recovery bookmark and again after the final read, or a read did not carry a result array | stop; re-read |
| `refused` (`details.reason`) | the tooling refused before any batch: for example `parity` with the counts per class, `unavailable` | nothing written (`writeState: none`); investigate read-only |
| `partial` | earlier seed batches landed and a later one was refused (typically a publication, an authority or capability change mid-seed), or every write landed inside the envelope but the pointer moved before the readback (`details.reason: pointer_moved_after_commit`) | the seed is create-only: read-only reconcile, then a **fresh** envelope at the new pin completes it |
| `write_uncertain` | a batch was sent and its outcome is not proven (a lost reply, a response that did not prove every statement, an unproven per-class accounting, a readback mismatch such as incomplete or unreadable parity, an unreconciled accounting or a prefix that is not at the pin) | **do not repeat.** Read-only reconcile (`--status --inventory`): evidence rows present and parity zero means the seed landed; a sealed capability at G + 1 means the seal landed (a replay answers `already_sealed`). Anything else is reported to the owner |

## 6. Recovery and rollback

The Time Travel bookmark before and after every write is recorded by the operator and is a recovery reference only. A write that **committed** but whose after-bookmark could not be read exits **4** with `reason: recovery_evidence_incomplete` (`writeState: committed`, `recoveryEvidence: {before, after}`): it is never exit 0 and never rerun, the Controller records the recovery gap and reconciles read-only; restoring is an owner decision under its own GO and is not part of this package. Before the seal, evidence rows are inert (no reader exists until the Stage A flip) and the legacy predicate is intact. **After the seal there is no rollback**: a code revert keeps the fence trigger, evidence is immutable, and a problem is fixed forward under a new owner decision.

## 7. What is proven offline and what is not

Proven on scratch SQLite built from the real migration chain with the real publisher: every refusal above before a write; the approved envelope (authority, pointer, capability) asserted by every write batch, with mutations immediately before the first and later batches; the seed accounting from database-reported counts at their own positions, malformed or misplaced counts reading as unproven, a concurrent duplicate insert reading as unreconciled, a failed parity read and a moved pointer never reading as a pass, a lagged or unverified sealed replay refused; freeze → retention prune → seed → seal over the frozen witnesses, and a tampered inventory refused; the bounds on every write command and the pre-send freshness after the bookmark; the committed-without-bookmark outcome; the pinned execution closure (a runtime read audit and a dynamic-loading scan); the seed witness order; replay idempotency; a publication between seed batches; lost replies at a seed batch and at the seal (never retried, reconciled read-only); catch-up over the contiguous prefix; the seal, the database fence against a restarted old-code publisher and the replayed seal; a write-blind transport reporting the accounting as unproven instead of zeros; the production binding contract (strict reads, result-returning write batches, the 100-bind and 100 KiB limits); and the bounded scale fixture ([evidence](../evidence/d1-migration/air-901-listing-evidence-offline-2026-12-10.md)).

**Not proven, to be recorded by the Controller from live reads under each GO:** production counts and the preflight bounds against them (the bounds are fixture-exercised sizes, not measured D1 execution limits, and the D1 statement duration of the set-based statements at those sizes is unmeasured); Cloudflare REST batch latency at the real batch count; the absence of old-code instances (the seal fence and the catch-up are the safety net, not acceptance of a known incompatible writer); the production export that produces the frozen bundle (AIR-902). The offline result is not a GO for any of them.
