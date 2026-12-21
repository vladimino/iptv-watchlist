# AIR-878 S5b W1: actual-D1 writer-readiness measurement (phase W1 execution evidence)

8 December 2026 (captured 2026-12-08T11:23:49Z), production D1 database `iptv`, phase W1 of the
[S5b measurement runbook](../../runbooks/film-search-measurement.md), executed under the scoped owner GO
recorded on [AIR-878](https://trello.com/c/4GJhyRxo) (exact phase-W statement digest
`be85241fec357dae4cc53712379c2d647a4349e38985f5823bceffa479c2c49e`, caps 2,000,000 rows_read/statement,
10,000,000 total, 5,000 ms/statement, 120,000 ms total). This is the first actual-D1 measurement of the
search-index preparation; the offline preparation evidence is
[air-878-s5b-measurement-prep-2026-12-07.md](air-878-s5b-measurement-prep-2026-12-07.md).

## Procedure fidelity

Target identity was verified before any statement (database `iptv`, uuid
`3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb`, matching `wrangler.jsonc`). The 10 pinned phase-W statements ran
in emitted order, **one request per statement, no automatic retries**, with the kit's `verify-step`
holdpoint after each: every response carried provider meta proving `rows_written = 0`, every statement
stayed inside its per-statement caps, and the operator-accumulated totals (250,946 rows read, 242 ms
provider duration) stayed far inside the cumulative caps, so no statement was ever sent past a threshold.
Whole-bundle `verify` re-checked the digest pin, all shapes and caps and both stop rules: **ok, no
refusals, no stops**. Schema read back **69** (≥ 60 precondition met). No production write, schema
change, flag, Task, backfill or activation was performed; the search-index maintenance gate was not
touched. Results below hold counts, ranks and plan-free aggregates only — no title, alias, query term or
film identifier left the database.

| Statement | rows_read | ms | rows_written |
| --- | --- | --- | --- |
| schema | 1 | 0 | 0 |
| catalog_counts | 26,612 | 27 | 0 |
| alias_histogram | 52,056 | 45 | 0 |
| alias_heaviest_count | 37,135 | 35 | 0 |
| alias_heaviest_chars | 37,135 | 39 | 0 |
| redirect_histogram | 29,995 | 20 | 0 |
| redirect_heaviest | 15,074 | 24 | 0 |
| owner_reclassification_counts | 166 | 6 | 0 |
| owner_affected_links | 477 | 19 | 0 |
| owner_affected_heaviest | 52,295 | 28 | 0 |
| **Total** | **250,946** | **242** | **0** |

## Measured state

Catalog (production D1 at capture): **14,983 Films**, 15 redirect sources, 11,217 alias rows over the
catalog, 385 watchlist Films. Owner domain in D1: **3 Film entries, all stored verified, 0 held**.

Alias distribution per Film: p50 = 1, p95 = 1, p99 = 2 (bucket cap 100 never approached). The heaviest
real units by accumulated aliases (ranks only): rank 1 — 43 aliases, 666 characters, longest alias 38;
rank 2 — 38 aliases, 481 characters, longest 23; rank 3 by count — 5 aliases, 144 characters. Placement
on the AIR-808 S3.2b offline fixture curve (interpolated slopes, labelled offline estimates, not a D1
claim): rank 1 ≈ 37 statements / 36,983 bytes, i.e. roughly an order of magnitude below the 480-alias
fixture anchors (255 statements / 360,550 bytes at 100 characters per alias). Redirect fan-in: maximum
1, p99 0 — every survivor carries at most one redirect source today.

Owner reclassification (stored versus recomputed under the live `classify` contract, payloads held
equal): **no drift**. All 3 Film keys recompute to their stored verified links (3 unchanged_verified;
0 held→verified, 0 verified→held, 0 relinked; 0 tv, 0 ambiguous, 0 unresolved). Changed links 0,
affected survivors 0, unresolved 0, cycle 0, depth-limited 0 — the affected set is **complete**
(`complete: true`) and empty, and `owner_affected_heaviest` legitimately returned zero rows, cross-checked
consistent by `verify`. Scope note: this measures the Film-kind rows present in production
`owner_review_entry` at capture (3); a future ordinary edit's payload changes are measured by the W2
owner-commit replay, not inferred here.

## Disposition

No material writer-workload regression is indicated by W1: the heaviest real unit sits far below the
measured fixture anchors, redirect fan-in is trivial (max 1), and the current owner document has zero
reclassification drift. Per owner decision A this is recorded as measured residual workload, with no
speculative optimization, cap or gate introduced. W2 remains the mandatory next proof before maintenance
enablement — now with a concrete, small expected scale: the unit experiment over the heaviest ranks
above (43-alias rank 1 first), and the whole-document owner experiment (full Film+Person document as
exported under its own GO, ordinary one-title edit sharing the drift batch — expected drift-free — plus
the unchanged recommit control) on a throwaway shadow database. W2 needs its own scoped authorization;
nothing in W1 authorizes it. Reader phases R1/R2 remain after AIR-877 populates the index.
