# AIR-850 (E2): offline exact apply candidate for the availability typed source references

**Date:** 7 Dec 2026, about 16:11 UTC (local scratch run). **Scope:** offline only. No production
read or write, no migration numbered or applied, no flag, Task or Access change, no forced run.
Repository base `a0eb987e1974224c046cb0014f8a1c4099bd053b` (`main` after AIR-863 evidence #1331).
Card: [AIR-850](https://trello.com/c/s1l6mDEw). Contract: [ADR 0248](../../adr/0248-availability-is-the-published-generation-related-to-film-id-at-write-and-read-by-film-id.md)
decisions 2, 9 and 12. Plan: [availability-source-refs-apply.md](../../runbooks/availability-source-refs-apply.md).

## What was prepared

The staged E1a file `migrations/staged/availability-source-refs.sql` is unchanged (4,806 bytes;
SHA-256 `2a2977759fe0b8607decde8872e94d83fc0a2081ef739c85fe7fd3173bc62e00`; Git blob
`3c3b8a4b71bb2f1888bd11d14b8585b8562a4aa9`, the same blob recorded at the START handoff).
`tests/availability-source-refs-apply-candidate.mjs` derives the numbered candidate mechanically —
predecessor guard for the then-actual predecessor (v68 at preparation; the worked form reads
68 to 69 and **reserves no number**), the staged file verbatim, the downgrade-trigger re-assertion
and the version bump — and executes it as one transaction, mirroring the atomic D1 batch the
production operator will send. The test pins the staged SHA-256, so any future byte change breaks
the candidate loudly instead of drifting silently.

Command (Homebrew sqlite3 first in PATH, as `npm test` arranges):

```bash
PATH="/opt/homebrew/opt/sqlite/bin:$PATH" node tests/availability-source-refs-apply-candidate.mjs
```

Result: exit 0. Final line: `availability source refs apply candidate (AIR-850): predecessor/duplicate/atomic refusals, populated preservation with NULL references, four index plans, measured build cost, publisher and Discovery compatibility on the candidate schema, bounded readback`.

## Fixtures mapped to the card handoff

- **Real predecessor chain:** scratch databases built from the active top-level chain to the
  predecessor explicitly (`migrated(PREDECESSOR)`, 0001–0068 at preparation), plus a v67 chain for
  the wrong-predecessor refusal. The staged file is outside
  every chain reader, and the test asserts no `0069` file exists.
- **Refusals leave the logical snapshot unchanged** (`.dump` before/after equality, not a claim of
  physical file-byte equality): predecessor v67, missing
  contract row, taken show column, taken stage column, taken index name, missing stage table,
  second apply, and a mid-file failure after the DDL inside the transaction (version stays 68, no
  column remains — the batch-atomicity mirror).
- **Populated preservation:** shows of two generations plus a Discovery row and show/member stage
  rows keep every pre-existing column value and NULL in all five new columns; the primary key and
  slot uniqueness are unchanged; a legacy column-list INSERT after the schema still succeeds and
  stays reference-less.
- **Indexes:** the four stored definitions match the ADR 0248 decision 9 predicates exactly; the
  by-film, unbound-TMDB, unbound-LID and reference-less probes seek their partial indexes with no
  scan or sort, and `published_epg_show_by_generation` still drives the generation read.
- **Old/new worker compatibility on the candidate schema:** the E1a publisher publishes the same
  legacy shows and generation as pre-schema with the setting unset/`off` (and writes no reference),
  and writes the evidenced references with it `on` (`canonical_film_id` still never written by E1a);
  Discovery member assignment assigns the same legacy rows in both modes, references only with the
  setting `on`. These are E1a compatibility fixtures only and do not independently prove E1b
  on-path binding semantics. Writer semantics themselves remain proven by
  `tests/availability-source-refs.mjs` (E1a) and the AIR-848 tests (E1b); this candidate changes
  no writer byte.
- **Bounded readback:** version 69 with one contract row, reference-less count for a seeded run,
  zero non-NULL references in both tables — the exact values the operator readback will assert.

## Measured build cost (offline, local scratch SQLite)

60,000 deterministic `published_epg_show` rows (30 runs), Homebrew sqlite3 via the test harness:

| Step | ms |
| --- | --- |
| Whole candidate (one transaction) | 121 |
| Five `ALTER TABLE … ADD COLUMN` | 92 |
| Index `published_epg_show_by_film` (matches 0 pre-existing rows) | 5 |
| Index `published_epg_show_unbound_tmdb` (0 rows) | 6 |
| Index `published_epg_show_unbound_lid` (0 rows) | 5 |
| Index `published_epg_show_reference_less` (all 60,000 rows) | 19 |

These are local scratch numbers (filesystem journal included in the ALTER timing), not a D1
measurement and not a production claim — order-of-magnitude evidence only: every predicate is
evaluated over the retained rows (only `reference_less` has existing entries), and D1 latency is
not proven by a local linear extrapolation. The transferable facts are the shape of the cost: the four
indexes are one scan to build the reference-less index over retained rows at roughly
19 ms per 60,000 rows locally, three empty-predicate builds are near-free, and the column additions
rewrite no row. The live show/stage counts are observed by bounded `COUNT(*)` at preflight and the
expectation is scaled from this measurement as an order of magnitude; no `rows_written` ceiling is derived from it
(production is Workers Paid). If the live count implies a build beyond a practical operator
window, the Controller stops and reassesses with the owner before applying.

## Limits and next steps

- No production observation was made or needed for this preparation; target identity, live schema
  version, counts, serving Worker version and the quiet attestation are all re-observed at
  numbering/preflight and must equal the exact owner L3 GO.
- The number, predecessor guard, version bump, operator window, generated reference and all pins
  are recomputed at admission by the schema delivery Controller (runbook steps 1–6) and re-reviewed
  on the exact HEAD before the numbered file merges.
- AIR-849/E1c continues independently; E3 activation (`AVAILABILITY_SOURCE_REFS` on) stays a
  separate operation after this schema apply and the applicable E1c delivery.
- Rollback stays forward-only: a code rollback leaves the additive columns unread with the setting
  off; any Time Travel restore is a separate owner decision.

## Review corrections (addendum, 7 Dec 2026)

Independent review of PR #1332 at `a0fc5dc0` returned HOLD with narrow fixture and runbook
corrections (no scope change). Addressed in the follow-up commit on the same branch: every scratch
fixture now builds to the predecessor explicitly (`migrated(PREDECESSOR)`) so a later unrelated
numbered migration cannot break this fixed worked example, keeping the staged SHA-256 pin; the
runbook gained the dormant-boundary preflight (read-only effective `AVAILABILITY_SOURCE_REFS=off`
check on the serving Worker immediately before apply, `flag_not_off` stop, recorded in acceptance
evidence, no automatic flag change and no new control plane); runbook relative links corrected to
`../`; the by-film read is attributed to E1c, not E2; `.dump` comparisons are described as logical
snapshot equality; local build timings are stated as order-of-magnitude evidence with D1 latency
unproven; and the candidate's publisher/Discovery fixtures are identified as E1a compatibility
fixtures that do not prove E1b on-path semantics. Production counts and operational verification
remain with the final numbered package. The measured values above are the original local run and
are unchanged by the wording corrections.

