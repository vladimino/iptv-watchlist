# Material-change rows of predictions, migration 0128: apply plan (AIR-1313)

**Status: applied on 1 January 2027 and accepted** ([evidence](../evidence/d1-migration/air-1313-0128-apply-2027-01-01.md)). Do not run it again. The plan below is kept as the record of the operation; the evidence records where the execution differed from it.

## Scope and pins

- Target: production D1 `iptv`. Predecessor: a complete, **applied and accepted** version 127 ([0127](catalog-enrichment-film-scope-retirement-0127-apply.md)). 0127 was applied and accepted on 2027-01-01 ([evidence](../evidence/d1-migration/air-822-0127-apply-2027-01-01.md)).
- File [`migrations/0128_film_stale_prediction_input.sql`](../../migrations/0128_film_stale_prediction_input.sql): SHA-256 `f71dab6343531aaf09abf9df2ca862df1ce803f51f917ef0cf41f71ef688b81b`, git blob `139a47da1fddfd9216315ce15d540d99bd5c28c3`.
- Decision: [ADR 0336](../adr/0336-material-change-rows-of-predictions-are-kept-by-database-triggers.md).
- Execution actor: the coordinating session of the AIR-1313 stream, after the owner GO. Accountable Controller: the Controller of that stream, who accepts the readback independently.
- Risk class: elevated (new live triggers on three written tables, one fill). No existing row changes except `schema_contract`.

## Write set and cost

One new table, seven triggers, `schema_contract` id 1 (127 to 128). The fill reads about what one material-change pass reads (83,519 rows on 2027-01-01) and writes one row per difference (568 then). The whole file is one transaction, so no source write can fall between the triggers and the fill; no quiet window is needed.

## Code order

The code works on both sides of the apply: the table is read only when `schema_contract.version` is 128 or later and the table exists, otherwise the computed pass stays. Deploy first. Code older than this release ignores the table.

## Preflight (read-only)

Check the SHA-256 of the file in the merged checkout and that the deployed Worker contains this release. Record the D1 Time Travel bookmark (`npx wrangler d1 time-travel info iptv`).

```sql
SELECT version FROM schema_contract WHERE id=1;                                              -- 127
SELECT COUNT(*) FROM sqlite_master WHERE instr(name,'film_stale_prediction_input')=1;         -- 0
```

## Apply

```sh
npx wrangler d1 execute iptv --remote --file=migrations/0128_film_stale_prediction_input.sql
```

One attempt. A failed, lost or ambiguous answer stops the operation: run the preflight again and report before any retry. No restore and no downgrade.

## Readback

```sql
SELECT version FROM schema_contract WHERE id=1;                                              -- 128
SELECT COUNT(*) FROM sqlite_master WHERE type='trigger' AND instr(name,'film_stale_prediction_input_')=1; -- 7
SELECT field, COUNT(*) FROM film_stale_prediction_input GROUP BY field;
```

Compare the last counts with the computed comparison (`MATERIAL_SQL` of [`src/film-prediction-runtime.js`](../../src/film-prediction-runtime.js), grouped by `field`), read in one statement each. A difference without an intervening metadata or prediction write is a stop. Then update the [migration index](../../migrations/README.md) and add dated evidence.

## Stop and recovery

Stop on a live version other than 127, a failed preflight line or an ambiguous readback. The SQL guard aborts the whole batch. A partly applied file leaves the version at 127, so readers keep the computed pass; the file then refuses to run again (the table exists), and the triggers already created stay live. Recovery is forward: a new numbered file refills or drops the table and its triggers.

Offline proof: `tests/film-stale-prediction-input.mjs`.
