# AIR-727: outcome measured-freeze payload schema candidate (preparation, not admitted/applied), 8 Dec 2026

Offline preparation evidence for the remaining additive schema package of [AIR-727](https://trello.com/c/Cm3N2hHa) node D3 ([ADR 0244](../../adr/0244-universal-film-enrichment-lifecycle-and-receipt-measured-provenance-accounting.md) decision 20): the `provenance_json` payload carrier on the existing immutable `canonical_producer_outcome` row, whose writer/reader code merged inertly in [PR #1364](https://github.com/vladimino/iptv-watchlist/pull/1364). **No production read and no production write; no number reserved; nothing applied.** Contract and procedure: [runbook](../../runbooks/canonical-producer-outcome-provenance-apply.md); schema contract: [D1 schema contract](../../reference/data/d1-schema.md#canonical-producer-outcome-outbox-schema-v38-adr-0208-accepted-applied-24-nov-2026).

## Delivered (preparation only)

- `migrations/staged/canonical-producer-outcome-provenance.sql` re-pinned to the actual predecessor: follows a complete version 71, provisional bump to 72 (SHA-256 `59f5cc14ee415fcda0acb3d170cb32555e0254e1d9cbe67759e33dfe3c22afa1`, blob `01c1a37ea4860905356a968fc8f539e843f9c400`, 5 statements). It still reserves no number and is in no apply path; admission re-pins number/predecessor mechanically.
- `tests/film-enrichment-d3-measured-writer.mjs` §8/§13 now run on an explicitly pinned **v71** predecessor fixture (chain prefix through `0071_catalog_enrichment_universal.sql`); ordinary writer/legacy sections keep the actual chain head. No deterministic collision with numbered 0071 or any later numbered landing (review P1.4).

## Offline proof (pinned v71 predecessor, populated)

- **Preservation:** 5,001 pre-existing outcome rows (1 legacy stopped + 5,000 seeded stopped rows) are identical across the staged apply (rowid and every pre-existing column compared before/after, read from the live table definition); every historical `provenance_json` stays NULL — zero backfill.
- **Old-probe vs new-shape (review P1.1):** the predecessor carries exactly 8 `canonical_producer_outcome%` objects (what the pre-#1364 probe `aee5810b:src/canonical-producer-events.js:109-129` requires) and the apply makes 10, which that probe reads as `invalid`; the #1364 probe accepts both. §13 asserts the 8 → 10 count, so the rollout floor (a #1364-compatible serving version) is pinned by a test, not only by the runbook.
- **Guard:** a second apply refuses; the same file on a v68 predecessor refuses before creating any object (no `provenance_json` column afterwards).
- **Probe verdicts:** unstaged v71 schema reads `{verdict: 'active', payload: false}` (legacy shape, compatible code path); after the staged apply `{verdict: 'active', payload: true}`; the payload column is immutable after insert (update refused by `canonical_producer_outcome_provenance_immutable`).
- **Real paths on the v71 fixture:** §8 exercises the Workflow pass and stop→held→recovered-stop outcomes with the payload applied — stored freezes are recorded atomically in each outcome batch, sequenced by durable `rowid` insertion order, with the zero baseline for a lineage's first outcome and NULL after a payload-less predecessor.
- **Cost (evidence, not a quota):** the staged apply itself (ALTER + index + trigger + version bump, one sqlite script over 5,001 outcome rows in the local stand-in) measured **41 ms**; report-read costs are recorded in the [D3 evidence](../catalog-enrichment/film-enrichment-d3-measured-writer-2026-12-08.md). Production `rows_written` is read at apply time by the window operator, never gated here.

## Limits / next steps

- Admission (number + predecessor) is the schema Delivery Controller's; the numbered form is derived mechanically from this staged file (guard/version/note only), the single-file window cloned from the v70 pattern, and the exact owner L3 GO presented before the numbered merge — all spelled out in the [runbook](../../runbooks/canonical-producer-outcome-provenance-apply.md).
- Until that apply lands, production outcome payloads stay NULL/unknown and D3's full acceptance (payload capability in production before any D4 activation) remains open. The measure gate stays `off`; AIR-738 stays held; no backfill is ever implied.
