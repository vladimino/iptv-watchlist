# Watchlist listing evidence: freeze, seed (G2), catch-up and seal (G3) — operator package (AIR-901, prepared offline, nothing run)

**Status: prepared offline; this page authorizes no operation.** The capture capability is installed (G1, migration 0073, [apply evidence](../evidence/d1-migration/air-900-0073-apply-2026-12-10.md)); the seed, catch-up and seal of [ADR 0246](../adr/0246-personal-facts-are-d1-native-relational-facts-by-film-id.md) 7.1 have **not** run. Each write command below is its own exact owner L3 GO, with its own pins, hold point and stop rule; a deploy performs none of them and a code revert changes no data. Before the seal the legacy authority is intact; after it the path is **roll-forward only** (the database fence cannot be removed by a code rollback, and evidence rows are immutable). The states and refusal meanings of the capability are in [Watchlist authority in D1](watchlist-authority-d1.md#listing-evidence-capture-and-seal-adr-0246-node-i7-installed-by-0073-publisher-capture-live-seed-and-seal-not-run); the offline proof is in the [AIR-901 evidence](../evidence/d1-migration/air-901-listing-evidence-offline-2026-12-10.md).

## 1. The package

| Piece | What it is | Writes |
| --- | --- | --- |
| `scripts/watchlist-listing-inventory.mjs` | **Offline freeze** of the legacy Watchlist fact inventory from one frozen, manifest-pinned bundle (the same bundle [`personal-baseline-dry-run`](personal-baseline-dry-run.md) plans over). It uses the one definition in `src/personal-baseline.js` (`planPersonalBaseline(bundle, {legacyInventory: true})`, which is outside the plan digest, so the plan, its digest and its accounting are unchanged). Prints a self-describing file (`watchlist-listing-legacy-inventory/1`) with the `legacyDigest` pin. | none (reads one local file) |
| `scripts/watchlist-listing-evidence-production.mjs` | The owner-only **operator**: `--status` (default, read only), `--seed`, `--catch-up`, `--seal`. It composes the delivered `seedListingEvidence`, `catchUpListingEvidence`, `sealListingEvidence` and `listingParity` of `src/watchlist-listing-evidence.js`; it adds the production transport, the pins, the preflight, the bounds, write tracking and readback verdicts. It is not a second seeder and never calls `activateListingCapture`. | only the named command, in the batches below |

Neither file is imported by the Worker or the build, and the operator runs only from an owner machine with the production D1 credential loaded as in the `iptv-credentials` skill (never printed). The target must be named `--target iptv`; the transport checks the account and the database UUID before any statement.

## 2. What each write command does

| Command | Batches | Idempotent | Moves | Refuses (before any write) |
| --- | --- | --- | --- | --- |
| `--seed` (G2) | several fenced batches (legacy rows in batches of at most 200 rows, then one set-based statement per retained class and phase, then the ledger): create-only, conflict-targeted, each re-guarding the capability generation and the pinned pointer | yes: a replay keeps the first witness and inserts nothing | evidence rows only; **not** `captured_through` | digest or pin mismatch, moved pointer or generation, sealed, bounds |
| `--catch-up` (G3) | **one** fenced batch: the retained classes above the prefix, the ledger rows first seen in (prefix, V], and the `captured_through` advance to V | yes for the rows; the CAS on the prefix refuses a second advance | evidence rows and `captured_through` | any pin moved, nothing to catch up |
| `--seal` (G3) | **one** fenced batch: parity re-asserted inside the batch, `captured_through` = V, flip to `sealed`, generation + 1, which arms the migration-owned fence | no: a second seal is a read-only no-op (`already_sealed`) | the capability (irreversible) | nonzero keyed parity, a lagged prefix, a moved pointer or generation, a missing or different inventory digest |

Order of witnesses in the seed (timed first, so a real time is kept): legacy facts with their own time, still-retained promoted members, usable retained `added`/`removed` changes, the current pointer's members; then untimed: legacy facts with unknown or malformed time (the key is kept with an unknown time and reported as degraded), retained witnesses whose snapshot time is outside the evidence shape (recorded unknown, never truncated), and finally every `watchlist_admission_pending` row of any state with an unknown time. Times are never invented and never taken from the ledger's mutable fields. A key that resolves to neither `letterboxd:<lid>` nor `tmdb:<n>` is excluded with its reason in the accounting. The accounting is **input = seeded + already present (+ excluded with a reason)** over the known durable source keys; unobserved prehistory is reported separately and is never an input.

## 3. Freeze (read only)

**3a. Inventory file (offline).** The frozen bundle is produced by the Personal baseline export (owner-gated, [AIR-902](https://trello.com/c/4JlUjOvZ)); this page does not produce it. Given the bundle:

```bash
node scripts/watchlist-listing-inventory.mjs bundle.json > legacy-inventory.json
```

The file records `bundle.manifestId`, `bundle.frozenAt`, `bundle.planDigest`, `counts` (input, distinct keys, duplicates inside the input, degraded-time keys, excluded), the `legacyFacts` and `legacyDigest`. The operator recomputes the digest from the facts and refuses a file whose own digest differs, so a hand-edited inventory cannot pass. The **frozen** inventory is the legacy half of the witness set; every later legacy fact written by the existing Watchlist `scan_facts` effect belongs to a snapshot that the capture or the catch-up covers by its D1 witness. The digest is **not** recomputed at the seal from a smaller array: the seal re-presents the digest of the G2 receipt.

**3b. Live read-only state.** `--status` reads only (strict `SELECT`s, counts and codes, never a film, member or lid):

```bash
node scripts/watchlist-listing-evidence-production.mjs --target iptv --status --inventory legacy-inventory.json
```

The Controller records, at the moment of numbering: `operatorSha256`, `manifestSha256` and the dependency list (each file by SHA-256), `schemaVersion` (73 or higher), `authority` (`d1`, writes `open`), the pointer (`version`, `snapshotId`, `revision`, `drained`), the capability (`mode`, `generation`, `capturedThrough`, `pointerVersion`) and `capabilityState`, the evidence counts by `witness_kind` and the unknown-time count, the retained counts (snapshots, members, changes, ledger rows) and, with `--inventory`, the keyed `parity` (the per-class `missing` counts may overlap; they are not a distinct union). Nothing in this document is a live value: the numbers of the day come from this command.

## 4. Exact envelopes (each a separate owner GO)

Every GO names the target `iptv`, the operator digest, the manifest digest, the `legacyDigest`, the pointer version V and the capability generation G read in the same preflight, and the hold point that follows. The digests are the ones `--status` prints at the admitted head; V is a pointer version and moves with every natural publication, so a GO is bound to the V it names (a moved pointer is the typed stop `pointer_moved`, never a silent re-pin).

**G2 seed** (one GO; hold point after it for the Controller's independent readback):

```bash
node scripts/watchlist-listing-evidence-production.mjs --target iptv --seed --confirm seed --inventory legacy-inventory.json --legacy-digest <legacyDigest> --manifest-sha256 <manifestSha256> --operator-sha256 <operatorSha256> --pointer-version <V> --generation <G>
```

Expected: `writeState: committed`, `result.accountingProven: true`, `result.accounting` with `inputDistinct = seeded + alreadyPresent`, `result.parity.missing: 0`, `after.evidence.total = before.evidence.total + result.accounting.seeded` (the equality is asserted only while the pointer version is still V; a natural publication during the seed adds its own capture rows), the capability unchanged. The **receipt's `legacyDigest` is the pin of the next two GOs.**

**G3 catch-up** (one GO, only when the prefix lags the pointer, for example after an old-code publication):

```bash
node scripts/watchlist-listing-evidence-production.mjs --target iptv --catch-up --confirm catch-up --inventory legacy-inventory.json --legacy-digest <legacyDigest of the G2 receipt> --manifest-sha256 <manifestSha256> --operator-sha256 <operatorSha256> --pointer-version <V> --generation <G> --captured-through <prefix>
```

Expected: `after.capability.capturedThrough = V`, `result.parity.missing: 0`. `nothing_to_catch_up` is not a failure: the prefix already equals V and the seal needs no catch-up.

**G3 seal** (one GO, irreversible):

```bash
node scripts/watchlist-listing-evidence-production.mjs --target iptv --seal --confirm seal --inventory legacy-inventory.json --legacy-digest <legacyDigest of the G2 receipt> --manifest-sha256 <manifestSha256> --operator-sha256 <operatorSha256> --pointer-version <V> --generation <G>
```

Expected: `after.capabilityState: sealed`, generation G + 1, `capturedThrough >= V`, the seven listing objects (the fence trigger included) still exact in the catalogue, the authority marker unchanged. The Controller's independent readback lists the capability, the pointer, the keyed parity (`--status --inventory`) and the catalogue; the sealed read is available only at the pinned generation (`everListed` needs the Stage A flip generation and is not part of this GO). No synthetic old-publisher run is ever made in production: the fence is proven offline on the real schema, and in production only by the natural traffic that follows.

## 5. Stop rules and typed refusals

The operator stops on the first of these and writes nothing unless it says otherwise; nothing is retried or repaired by hand. The D1 transport proves every statement of a batch; a response that does not prove every statement is `write_uncertain`.

| Stop (`reason`) | Meaning | Action |
| --- | --- | --- |
| `manifest_sha256_mismatch`, `operator_sha256_mismatch` | the executable artifact differs from the GO | stop; re-pin at the admitted head |
| `legacy_inventory_required`, `legacy_digest_required`, `legacy_inventory_mismatch`, `inventory_digest_mismatch`, `inventory_shape`, `inventory_unreadable` | the frozen inventory or its pin is missing, malformed or differs | stop; regenerate the file from the pinned bundle; a different digest is a different GO |
| `schema_unexpected`, `schema_absent` | below 73, or the seven listing objects are not exactly present | stop; reconcile with [AIR-900](https://trello.com/c/0MaKE8EL) read-only |
| `capability_absent`, `capability_invalid` | no marker row, a malformed row or a prefix ahead of the pointer | stop and return to the AIR-900 reconciliation; **never** run `activateListingCapture` here |
| `authority_not_d1` | the Watchlist authority marker is not `d1` | stop |
| `pointer_moved`, `generation_moved`, `captured_moved`, `intervening_write` | a publication or another operation moved a pin between the read and the send | stop; re-read; a new GO names the new pin |
| `lagged` (seal) / `nothing_to_catch_up` (catch-up) | the prefix is behind the pointer / already equal | run catch-up first / skip it |
| `sealed`, `already_sealed` | the capability is sealed (a different generation / the replay of this seal) | read-only; `already_sealed` is the reconciliation of a lost seal reply |
| `bounds_exceeded` | a live count or the inventory is above the preflight bound (retained rows, ledger rows or distinct legacy keys) | stop; the owner decides whether to raise the bound in a new envelope (the bounds are an operator safety valve, not a product constraint) |
| `preflight_stale`, `unknown_state` | the preflight is older than five minutes, or a read did not carry a result array | stop; re-read |
| `refused` (`details.reason`) | the tooling refused before any batch: for example `parity` with the counts per class, `unavailable` | nothing written (`writeState: none`); investigate read-only |
| `partial` | earlier seed batches landed and a later one was refused (typically a publication moved the pointer mid-seed) | the seed is create-only: read-only reconcile, then a **fresh** G2 envelope at the new pin completes it |
| `write_uncertain` | a batch was sent and its outcome is not proven (a lost reply, a response that did not prove every statement, an unproven per-class accounting, or a readback mismatch) | **do not repeat.** Read-only reconcile (`--status --inventory`): evidence rows present and parity zero means the seed landed; a sealed capability at G + 1 means the seal landed (a replay answers `already_sealed`). Anything else is reported to the owner |

## 6. Recovery and rollback

The Time Travel bookmark before and after every write is recorded by the operator and is a recovery reference only; restoring is an owner decision under its own GO and is not part of this package. Before the seal, evidence rows are inert (no reader exists until the Stage A flip) and the legacy predicate is intact. **After the seal there is no rollback**: a code revert keeps the fence trigger, evidence is immutable, and a problem is fixed forward under a new owner decision.

## 7. What is proven offline and what is not

Proven on scratch SQLite built from the real migration chain with the real publisher: every refusal above before a write; the seed accounting and witness order; replay idempotency; a publication between seed batches; lost replies at a seed batch and at the seal (never retried, reconciled read-only); catch-up over the contiguous prefix; the seal, the database fence against a restarted old-code publisher and the replayed seal; a write-blind transport reporting the accounting as unproven instead of zeros; the production binding contract (strict reads, result-returning write batches, the 100-bind and 100 KiB limits); and the bounded scale fixture ([evidence](../evidence/d1-migration/air-901-listing-evidence-offline-2026-12-10.md)).

**Not proven, to be recorded by the Controller from live reads under each GO:** production counts and the preflight bounds against them; Cloudflare REST batch latency at the real batch count; the absence of old-code instances (the seal fence and the catch-up are the safety net, not acceptance of a known incompatible writer); the production export that produces the frozen bundle (AIR-902). The offline result is not a GO for any of them.
