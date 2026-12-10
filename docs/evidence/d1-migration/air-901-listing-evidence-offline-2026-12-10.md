# AIR-901: Watchlist listing evidence seed, catch-up and seal — operator package, offline proof (10 Dec 2026)

[AIR-901](https://trello.com/c/w6Tjwflo), [ADR 0246](../../adr/0246-personal-facts-are-d1-native-relational-facts-by-film-id.md) 7.1 (G2 seed, G3 catch-up and seal). **Offline preparation only, no production read or write was made**: scratch SQLite built from the real active migration chain (0001 up to the numbered G1 file 0073) with the real Watchlist publisher. Code base `main` `533c1c9` (the evidence document of the 0073 apply, [AIR-900](air-900-0073-apply-2026-12-10.md)). This page authorizes no operation; the operator package and its exact envelopes are in the [runbook](../../runbooks/watchlist-listing-evidence-seed-seal.md).

## What changed

| File | Change |
| --- | --- |
| `scripts/watchlist-listing-evidence-production.mjs` (new) | owner-only operator: `--status` (read only), `--seed`, `--catch-up`, `--seal`; pins, preflight, bounds, write tracking, readback verdicts; composes the delivered `src/watchlist-listing-evidence.js` |
| `scripts/watchlist-listing-inventory.mjs`, `scripts/watchlist-listing-inventory-format.mjs` (new) | offline freeze of the legacy inventory from one frozen bundle, and the shared file format with its digest check |
| `src/personal-baseline.js` | `planPersonalBaseline(bundle, {legacyInventory: true})` additionally returns the frozen legacy facts and their digest **outside** the plan digest (one definition of the inventory; the plan, its digest and its accounting are unchanged) |
| `scripts/d1-adapter.mjs` | additive `executeRenderedResults`: the same single atomic HTTP batch and no-retry rule as `executeRendered`, returning the proven per-statement rows |
| `src/watchlist-listing-evidence.js` | **inert fix**: a write batch whose transport returns no per-statement rows no longer yields fabricated zero counts; seed and catch-up answer `accountingProven: false` with `null` counts |

The fix closes a real gap found while tracing the operator path: the existing production binding (`createPublishedBinding`) discards the rows of a write batch, so every `SELECT changes()` accounting statement of the seed would have read as 0 and the receipt would have reported `seeded: 0` for rows that were written. With the fix an unproven accounting is reported as such, and the operator's own binding returns the rows.

## Pins at this head

| Pin | Value |
| --- | --- |
| Operator SHA-256 | `882a86c06d4c4784e80d1d520696ecb8d26994d87e92f1bfb7e757a7c690847a` |
| Manifest SHA-256 (the closure of the operator's relative imports, each file by SHA-256, as `--status` prints) | `b91e3bc1c97ad34a1213e19ec6e081b34fb78a33d83e9a5d18ceea9922bd7631` |
| Preflight bounds | 100 000 distinct legacy keys, 1 000 000 retained member plus change rows, 1 000 000 ledger rows (an operator safety valve measured against the fixture below, not a product constraint) |

These digests describe this head only. A GO names the digests `--status` prints at the admitted head; any later change to a file of the closure changes them. The G1 operator's manifest digest also moves because `src/watchlist-listing-evidence.js` is in its closure; the G1 apply is complete and recorded, so this is a historical pin, not a pending operation.

## Test: `tests/watchlist-listing-operator.mjs` (core suite)

1. Dormant: not imported by the Worker or the build, never calls `activateListingCapture`, no target means a configuration report, every usage error exits 2.
2. `--status`: read only, counts only (no lid or key is printed), the capability state, the keyed parity over the pinned inventory.
3. Every refusal happens before a write (no batch is sent): manifest and operator digest, missing or different inventory digest, omitted inventory, moved pointer, moved generation, catch-up with nothing to do or a moved prefix, the seal at the pointer with nothing seeded (parity), authority not `d1`, both bounds, a missing listing object, a sealed capability.
4. Seed: `inputDistinct = seeded + alreadyPresent`, the evidence total equals before plus seeded, parity zero, timed legacy witness first, unresolved current member seeded without a Film, malformed legacy time kept as an unknown time, ledger-only key unknown time, the prefix not moved, the receipt carries no key, and a replay inserts nothing.
5. A publication between seed batches: `partial`, the pointer moved and the prefix left behind; a stale pin is `pointer_moved`; a fresh envelope at the new pin completes the seed; the seal is `lagged` until catch-up; catch-up advances the prefix and a second one is `captured_moved`; the seal is one batch with the seed receipt's digest; a restarted old-code publisher is aborted by the database (`watchlist_listing_sealed_uncovered`); a replayed seal is a read-only `already_sealed`.
6. Lost replies: a seed batch whose reply is lost committed and nothing after it was sent or retried (`write_uncertain`); read-only reconciliation sees the partial seed and a fresh envelope completes it; a lost seal reply committed and the replay reconciles as `already_sealed`.
7. A write-blind transport: the tooling reports `accountingProven: false` with `null` counts, and the operator stops `write_uncertain` with `accounting_unproven`.
8. The production binding contract over a fake adapter: strict reads, result-returning write batches, the 100-bind and 100 KiB limits, a 2001-statement batch refused; the runner path (`--status`, `--seed`) with the bookmark before and after, a mismatching inventory digest and a wrong pin each stopping with `writeState: none`.
9. The freeze: the plan digest is unchanged by the option, only records with a watchlist fact are inventory, a tampered, reformatted or unreadable file is refused, and the CLI prints the same digest.
10. Bounded scale (offline, SQLite): 40 retained snapshots × 1 000 members, 1 975 change rows, 3 000 ledger rows and 20 000 legacy facts gave 23 988 evidence rows with zero missing keys; the seed took 103 write batches whose largest held 9 statements and 18 222 bytes with a largest statement of 2 254 bytes (the transport defaults are 1 000 statements, 1 MiB and 100 KiB). The retained classes are one set-based statement per class and phase; only the legacy rows are chunked, 25 rows (100 binds) a statement and at most 200 rows a batch. The seal ran in one batch after the parity read. These are **fixture timings of a SQLite stand-in, not D1 latency and not production counts**.

Existing suites run unchanged and green: `watchlist-listing-evidence`, `personal-baseline`, `personal-g1-window`, `personal-g1-candidate`, `personal-g1-admitted-tree`, `d1-adapter`.

## Not verified here

Production counts and their relation to the bounds, Cloudflare REST latency for about one hundred batches, the absence of old-code instances (the catch-up and the seal fence are the safety net), and the production export that produces the frozen bundle ([AIR-902](https://trello.com/c/4JlUjOvZ)). The inventory format is shared with AIR-902 through `planPersonalBaseline`; its tree was not read. Offline PASS is not Done: the card closes on the sealed capability, `captured_through` equal to the pointer, zero missing keys over every source and the independent readback, each under its own owner GO.
