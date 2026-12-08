# AIR-795: Events online bulk history import — offline preparation

8 December 2026 (UTC). Preparation only: **no production listing, read or write was run for this evidence, and no import was executed.** Everything below ran offline against a scratch D1 over the real migration chain (through 0070) and an in-memory stand-in for the read-only R2 source. The live predecessor at preparation time is the one recorded by [AIR-794](https://trello.com/c/LJzpZTIT): migration 0070 applied, production D1 `iptv` at schema v70, Events authority `r2`/0, the four manifest tables empty — re-verified live by `--status` at execution time, never taken from this page.

## What was prepared

- **Minimal dormant driver** `scripts/events-history-import-production.mjs`: every pass is the delivered library (`src/event-history-import.js`) over the delivered read-only source (`scripts/events-history-map.mjs` `r2Source`, strict listing, zero retries) and the strict production D1 wiring the other operators use (pinned target `iptv`, `exactBinding`/`accountedFetch`, zero write retries). No second state machine, no Worker reachability, no new table, index or staging.
- **Commands.** Read-only: `--pins`, `--status`, `--measure`, `--decisions`, `--parity`, `--legacy-link`, `--readiness`. Writes: `--listing` (`baseline`/`verification` only — `final` is refused), `--read`, `--apply`, `--record-conflict`, `--record-exception`, `--exceptions-apply`. Every write requires `--target iptv`, `--confirm <command>`, `--operator-sha256 <composite>` and `--go <recorded owner GO link>`; a mismatch refuses before production is opened. Per-invocation bounds are enforced in code: `--max-rows` default 250 (hard cap 1,000), `--page-size` default 200 (hard cap 500), zero retries, 30 s per-request timeouts.
- **Exact plan** in [the Events history import runbook](../runbooks/events-history-import.md#online-import-plan-air-795-prepared-8-dec-2026-not-executed): pins, dated capacity planning from AIR-792 (2,102 objects / 2,099 ids / 3 conflict candidates / raw max 3,127 B — a 5 Dec 2026 observation, not a fresh measurement), the measure/status/listing/read/apply/decision/verification/legacy-link/parity sequence with holdpoints, stop conditions and resumption rules. Legacy writers stay running throughout; there is no quiescence, no final pass and no switch in this plan (AIR-720).

## Pins (recomputed by `--pins` at preparation)

| Pin | Value |
| --- | --- |
| Tool / mapping | `events-history-import/1` / `1` |
| Operator composite SHA-256 | `a3b770c297f0fb89189daf53f20e87266e5a634b3ec90c10b12d09ef35f851b5` |
| Driver file SHA-256 | `c02c653c6a2f2e19403dea0953fe4d37dba2f25ee25a399d6e5e689060b50255` |
| Library (`src/event-history-import.js`) SHA-256 | `abe10256316b4d4e2312489d045a497da8e51bbdca189eda12dc4a5565b3177f` |
| Mapper CLI (`scripts/events-history-map.mjs`) SHA-256 | `3aeb5e34cfcd101f839f9ae07e72891a5d015dd6a09153c1d872b9769ddc7582` |
| Manifest migration (`0070`) SHA-256 | `b370b067653c1c5be15b7a5a59066850a8f6b10904e084d33ae69a405e3849fe` (matches the AIR-794 applied pin) |
| Target | production D1 `iptv`, UUID `3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb` |

The composite is the SHA-256 over the `path:sha256` lines of the eight pinned files `--pins` lists. The checkout commit a GO names must be the clean reviewed tree `--pins` prints at execution preparation; any pinned byte change is a new digest and a fresh GO.

## Offline fixture proof (`tests/events-history-import-driver.mjs`)

One scenario through the driver's own gates, plus refusals:

- **Argument gates.** `final` listing refused; a write without `--confirm`, with a wrong `--operator-sha256`, or without an https `--go` link is refused; there is no switch command; `--max-rows` above the hard cap and a non-prefix `--after` are refused; a conflict disposition without an explicit `--register-alias` is refused. A wrong-digest listing attempt wrote zero manifest and zero pass rows.
- **Partial/resumed baseline.** `--max-pages 1` left the pass `listing` with 2 of 8 objects; the next baseline invocation resumed the same pass to `complete` (8 new). `--status` mid-run reported the schema present, authority `explicit_r2` generation 0, manifest `{listed: 2}`.
- **Bounded read.** Three `--max-rows 3` invocations threaded by `--after` + carry file: `continue`, `continue`, `done`; the unparsable object became one open `invalid_json` exception, the other seven objects `held`.
- **Owner-decision holdpoint.** The apply sweep imported the five unambiguous archive objects, then stopped at the two-key conflict group (`owner_decision`, zero Events for that id). `--decisions` listed both keys with their exact etags and differing field names and the one open non-conflict exception. A disposition recorded for a wrong etag was refused (`disposition_unknown_version`); the exact-etag `canonical` + `evidence`/`register_alias` decisions and one `evidence_only` decision then resumed the group from manifest facts alone.
- **Late object.** An object published after the baseline (behind every cursor) was found by the next complete verification pass (`new: 1`) and imported by bounded sweeps; a second verification pass found `new = changed = absent = 0`.
- **Legacy link.** A queue document with a matching removal candidate answered `match: 1, settled: false` and blocked readiness; an empty queue answered `settled: true`. No index or DDL exists or is added (the lookup shape is pinned by the AIR-793 transport tests).
- **Parity and readiness.** `verifyParity` through the driver: `ok: true`, 9 objects checked, order matches. Final manifest counts `{imported: 7, alias: 1, evidence: 1}`, no open exceptions, 8 legacy-key registrations. Readiness with the settled link answered `ready: true` and `accepted: false` — the expected online result, since no `final` pass exists in this plan.
- **Measure.** Aggregates only over the injected source (3 objects, 2 mapped, 1 `invalid_json`); the printed output contains no key, id or etag.

## What this does not show

- **No fresh production measurement.** The real corpus was not listed or read for this preparation; AIR-792's 5 Dec 2026 numbers are planning input only. The plan's measure holdpoint (strict `events/items/` listing + one conditional GET per object, aggregates only, under a separate read GO) is the first fresh measurement, and it gates every write.
- **No owner dispositions yet.** The three AIR-792 conflict candidates have no recorded decision; their keys/etags are runtime facts the `--decisions` holdpoint prints at execution. No default or inference is prepared here.
- **No legacy-link verdict on real facts.** Settled/match above are fixture outcomes; the real queue document is read at execution (one read-only GET of `enrichment/removal-rating-lookups.json`).
- **No production transport proof.** Round-trip and statement bounds are the AIR-793 offline transport measurements; the driver adds zero retries and stops on an unknown write outcome for `--status` reconciliation.

## Remaining owner decisions before execution

1. The exact import GO naming the composite digest above, the reviewed checkout commit, the bounds and the holdpoints — one GO for the write sequence, after independent exact-head review.
2. The scoped read authorisation for the measure holdpoint and the single removal-queue document read (bucket `iptv`, prefix `events/items/` plus that one key, strict listing, conditional reads, zero retries, aggregates only).
3. At runtime: one `canonical` + per-key `evidence`/`register_alias` decision for each conflict group `--decisions` prints (exact etags), `evidence_only` decisions for any non-conflict exceptions, and a disposition for any legacy-link `match` or absent key. An unresolved exception or conflict at the end is a HOLD, not Done.

Editorial: the future-import references to AIR-794 in the runbook status/preconditions, the Events contract and the migration registry now name AIR-795; the historical AIR-794 schema package, pins and apply evidence are unchanged.
