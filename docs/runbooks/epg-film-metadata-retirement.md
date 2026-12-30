# EPG Film metadata input retirement (AIR-818, ADR 0244 D8c)

**State:** performed by the change that set `EPG_FILM_METADATA_RETIRED` to `true` in `src/canonical-producer-required-children.js` (owner GO, 30 December 2026, [measurement](../evidence/catalog-enrichment/air-818-epg-metadata-retirement-2026-12-30.md)). The owner accepted that rows per drain step and the old-versus-derived class census of precondition 3 were not measured. It is a code constant, not a feature flag. Step 3 below is the acceptance that follows the deploy.

## What the flip changes

`filmFactsOf` stops copying the published document's `metadata` (year, runtime, synopsis, poster, URL, genres, people version) and `sync` clocks into the EPG `film_facts` input. Catalog Enrichment remains the automatic writer of `film_metadata`.

Unchanged:

- the EPG `film_facts` unit itself (title, canonical identity, the sealed `dimensions`);
- availability, person units, stored rows and provenance history;
- the required children of a `film_identity` obligation and of `epg_commit`, and `liveCoverageObligations` (the `film_facts` child is still emitted);
- the year-only input of owed admission facts (`src/canonical-producer-admission-handoff.js`). It reads the Discovery or rated source, not the published document.

`film_sync_state` receives no new clocks from the EPG. No runtime code reads those clocks to decide freshness; the legacy `metadata_sync` stage is another writer of the table and has its own retirement. With the flip, `dimensions.metadata` of the published document is still sealed into `film_dimension`, so a Film can carry a metadata dimension without a `film_metadata` row.

## Preconditions

1. The native prerequisites of AIR-818 are complete (D7, D8a, D8b).
2. A dated read-only measurement of the EPG receipts shows no field effect the retirement would lose (query below).
3. The D8c gates of ADR 0244 hold: AIR-697 is done; Catalog Enrichment coverage by applicable part (including source absence and identity correction) is at least equal to what the EPG input gave; the cost, latency and fairness evidence required before D8c exists. The receipt query below is not that coverage census.
4. The owner gives an operation-specific GO.

```sql
SELECT COUNT(*) AS receipts, SUM(measure_fills) AS fills, SUM(measure_adoptions) AS adoptions,
       SUM(measure_replacements) AS replacements, SUM(measure_source_absent) AS source_absent
FROM canonical_write_receipt
WHERE state='applied' AND origin IN ('epg','catalog_enrichment','metadata_sync','dictionary')
  AND origin='epg' AND operation IN ('film_facts','film_metadata') AND settled_at>=?;
```

## Operation

1. A pull request sets the constant to `true`, updates the assertions of `tests/canonical-film-writers.mjs` that pin `false`, reworks the case of `tests/film-metadata-provenance.mjs` that depends on the EPG writing metadata, and updates the architecture diagram and this state line.
2. Deploy outside a running Producer chain. A unit planned by the old code has another content digest, so its pending receipt is not replayed by the new code; a later pass supersedes it.
3. After the next two natural EPG generations: the run passes, `liveCoverageObligations` returns to its earlier level, `film_facts` receipts carry no field effect, and no new blank Films accumulate.

## Rollback

Revert the constant and deploy. The EPG input resumes with the next generation. No data restore is involved: the retirement deletes and rewrites nothing.
