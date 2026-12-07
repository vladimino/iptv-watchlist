# ADR 0249: Person/credit writer bounds follow platform constraints and stated risks, not our own derived constants

**Status:** Accepted (option A)
**Original decision date:** 2026-12-07 (Product Owner, option A, reviewed HEAD `86a23b5`)
**Recorded at:** 2026-12-07
**Approval source:** https://github.com/vladimino/iptv-watchlist/pull/1323#issuecomment-7482154903
**Related work:** AIR-755; https://github.com/vladimino/iptv-watchlist/pull/1278
**Supersedes:** None. Amends [ADR 0126](0126-epg-producer-layer-person-credits.md) decision 5 (the 50-credit cap per Film) only; the rest of ADR 0126 and its original approval are unchanged.
**Superseded by:** None

## Context

- ADR 0126 decision 5 caps a Film's credit list at 50 credits and gives the reason: "the 60-statement cap of `mutateFilm`". The 50 is derived from our own `MUTATION_STATEMENT_CAP=60` (one legacy statement per credit), not from a Cloudflare limit.
- ADR 0125 decision 4 is a different, provisional limit: at most 50 *units per pass*. It is not a credit bound, and this ADR does not change pass scheduling.
- D1 limits (https://developers.cloudflare.com/d1/platform/limits/, read 2026-12-07) that are real: 100 bound parameters per statement, 100 KB per SQL statement, 2,000,000 bytes per string/blob/row, and 30 s for the whole batch (footnote 3 of that page). A `db.batch()` counts as one query against the invocation limit and no 60-statement cap is documented. 2 MB per JSON string is a per-value limit, not a guarantee that a batch of that size is safe within the 30 s and the cost envelope.
- Production census 2026-12-07 (SELECT only, Controller): five Films have at least 50 stored credits, maximum 129. These are stored counts and show the data shape; they are not measured per-write sizes. Today the writer rejects lists that exceed 50 credits with `film_person_bounded` (a list of exactly 50 is accepted).
- Derived chain inside this writer contract: per-credit/per-id legacy statements -> `MUTATION_STATEMENT_CAP=60` -> `CREDITS_PER_UNIT_MAX=50` -> `SHADOW_STATEMENT_ALLOWANCE=80` (58 rows + 6 alias statements + 14 fixed, rounded) -> `SHADOW_CREDIT_PERSONS_MAX=80` (an id list bound once per statement under 100 binds), `ADMIT_EXPLICIT_MAX=20` (explicit admissions per credit write) -> `PERSON_ITEMS_PER_UNIT_MAX=40` (2 binds per trusted id under 100 binds) and key lookup chunk 40.
- The evidence-neighborhood reads carry further constants (8 holders, 200 records, 600 rows, 200 keys, 6 rounds). The accepted 2400/3200/default chain measurements establish aggregate call cost. They do not establish that any of these numbers is a justified limit.

## Decision (proposed)

1. A bound on writer input must name its source: a provider limit, a measured cost, or a concrete correctness risk with its causal chain. A count derived from another of our constants, or a stored-data shape, is not a justification.
2. Remove, as normative limits of the Person/credit contract, the input and statement-count ceilings that exist only because of the derived chain above: the 50-credit cap per Film (ADR 0126 decision 5), the 40 external ids plus aliases per Person unit, the 80-statement shadow allowance, the 80 credited-Persons ceiling and `ADMIT_EXPLICIT_MAX=20` (already retired together with the explicit credit admissions in the AIR-755 implementation). Use a bound JSON list (`json_each(?)`) or set-based statement only where it removes a real bind limit or simplifies the SQL; a broad SQL rewrite is not a condition of this decision. Credit order (ordinals), the existing receipt tail and the revision/authority fences stay exactly as they are.
3. The evidence-neighborhood reads prefer indexed, complete evidence within the existing execution envelope. The entity ceilings above (holders, records, rows, keys, rounds) are not carried forward as limits and are not renamed budgets. A specific guard stays only where its real constraint or risk and the causal justification are written down with it. The snapshot retry count is a different concern from entity ceilings and stays as it is.
4. If a genuinely exhausted resource (batch time, bind or size limit) stops a write, the outcome is a technical, retryable failure under the existing retry/resumption mechanisms. It is never an identity verdict and never a silent permanent self-admission of a record on truncated proof. A deterministic resource failure is not retried unchanged indefinitely: it uses the existing technical outcomes and replanning, not a new generic recovery engine. Native-first admission and lossless evidence are preserved. Work that occurs after the baseline is not left to a one-time baseline reconciliation.
5. Product source-selection limits that are intentional (what a source supplies) stay; they are not infrastructure ceilings.
6. Not decided: `MUTATION_STATEMENT_CAP` for writers outside this contract (Film writers, dimension retirement, localization), ADR 0125 decision 4 and pass scheduling, any production activation, flag, migration, backfill or manual run.

## Alternatives considered

- Keep the 50-credit contract and split larger lists across units: rejected as a permanent product refusal built on our own constant (concept review, 2026-12-07).
- Raise the constants: rejected, an arbitrary larger constant keeps the same premise.
- Rename the neighborhood limits as resource budgets: rejected, the measurements do not justify the specific numbers.

## Consequences

Films with more than 50 credits (stored maximum 129) become writable in one atomic batch. A larger batch means more statement time and rows written (billed on Workers Paid): delivery tests a representative ordinary workload grounded in actual catalog facts, not a 2 MB stress target. Writers of other domains keep their own caps until their owners decide.

## Recovery and migration boundary

No schema change. Reverting the code does not undo committed shadow rows, holder revisions or receipts; those remain as written and need their own reconciliation if ever reversed. This ADR authorizes no production operation, migration or activation.

## Evidence

- Original decision: AIR-755 reviews of 2026-12-07 on https://github.com/vladimino/iptv-watchlist/pull/1278
- Implementation: not delivered
- Dated verification: D1 limits page read 2026-12-07; production census as quoted by the Controller (SELECT only, rows_written=0)
- Uncertainty: per-write credit sizes are not measured; batch time at 129 credits plus shadow has not been measured.

## Follow-ups

Implementation within the existing AIR-755 / [PR #1278](https://github.com/vladimino/iptv-watchlist/pull/1278) scope (no separate delivery card by default); this acceptance authorizes it without a separate Implementation GO, with the existing prerequisites, and authorizes no migration, authority flip, backfill, manual producer run, flag or Task change. Owners of the shared `MUTATION_STATEMENT_CAP` writers are coordinated, not changed.
