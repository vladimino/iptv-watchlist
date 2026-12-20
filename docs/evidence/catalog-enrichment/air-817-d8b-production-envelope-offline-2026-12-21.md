# AIR-817 D8b: dormant production credits-census envelope (ADR 0244)

Captured 21 Dec 2026 (UTC). Level **L0: repository code, schema and fixture tests only. No production read or write, no census was run, nothing here claims live parity or authorizes EPG credits retirement.** Card: [AIR-817](https://trello.com/c/Rqg2B3EJ). Engine: [AIR-962](air-962-credits-parity-census-offline-2026-12-16.md). The output contract is the one [AIR-897](https://trello.com/c/vdnOqIlv) asked for in [section 3 of the observation envelope](../prediction/air-897-x2-observation-envelope-2026-12-12.md#3-o2-is-the-d8b-census-not-a-second-one). D6 ([AIR-814](https://trello.com/c/qW7SvUlp)) is Done and is the prerequisite of the production census and of the retirement.

## What was delivered

| Item | Path |
| --- | --- |
| Dormant SELECT-only paced production reader | `scripts/catalog-credits-census-production.mjs` |
| Engine (unchanged classifier; `--status` now names the production operator) | `scripts/catalog-credits-census.mjs` |
| Fixture tests of the envelope (sqlite D1 REST stub, synthetic ids) | `tests/catalog-credits-census-production.mjs` (core suite) |
| Runbook | [catalog-credits-census.md](../../runbooks/catalog-credits-census.md) |
| Domain contract | [catalog-enrichment reference](../../reference/domain/catalog-enrichment.md#credits-parity-census-d8b-air-962-engine-and-air-817-production-envelope-not-runtime) |

There is **no new API, route, producer, table, flag, queue, migration or mirror**, and no change to the EPG credits writer. Merging the operator authorizes nothing. A live census needs an operation-specific owner GO naming `operatorSha256`, `adapterSha256`, `statementsDigest`, page size, `--max-statements`, the UTF-8 field and response bounds, snapshot level `observed`, and the catch-up expectation. The sanitized aggregate report goes to AIR-897 before any EPG credits retirement. There is no second sweep.

## Envelope pins (recomputed by `--status`; not an execution GO)

`--status` is local and needs no credentials. It prints:

- `operatorSha256` — SHA-256 of the four pinned files (`catalog-credits-census-production.mjs`, `catalog-credits-census.mjs`, `d1-adapter.mjs`, `published-epg-production.mjs`)
- `adapterSha256` — SHA-256 of `scripts/d1-adapter.mjs`
- `statementsDigest` — digest of `READ_STATEMENTS` in the engine
- `pageSize` 100 / `pageSizeCap` 200
- `fieldBytes` 65536 / `maxResponseBytes` 4 MiB
- `pacing.minIntervalMs` 100
- `snapshot.level` `observed`, `atomic` false, `coverageIdentity` `count_only_membership_not_proven`
- `claims.liveParity` false, `claims.retirementReady` false

A byte change of any pinned file changes the digest the GO must name. Do not copy values from this page into a GO.

## Method

The production operator does not add census SQL. It hands the engine a `read(sql, params)` that:

1. refuses anything that is not a pinned SELECT (`assertReadOnly` then `adapter.inspect`);
2. wraps fetch in a SELECT-only transport guard (no `{batch}`, no second statement, no write verb) and stops if the provider reports `rows_written > 0` or `changed_db`;
3. paces request starts at 100 ms;
4. forces `snapshotLevel: 'observed'` and stops if the engine claims `consistent`;
5. refuses to write a report containing `film:` or `person:`;
6. creates the report file exclusively at mode 600.

`--run` checks the three digests and that the report path does not yet exist **before** any database contact. `--estimate` is a bounded pre-read (marker, catch-up, high water, cohort, statement budget) and is not a census.

## Offline proof

`tests/catalog-credits-census-production.mjs` on the real migration chain with a sqlite D1 REST stub: argument exactness and HTTPS GO, local `--status` with no credentials and no network, transport refusals before any request, pacing of successive starts, digest mismatch and existing-report refusals before any request, a full `--run` over a closed catch-up that stays `observed` with `plan_current` 1, byte-identical database, aggregate-only output, mode 600 report, catch-up expectation mismatch on an open row, a injected `consistent` claim refused, wrong target identity stopped after the GET, and `src/` / `wrangler.jsonc` / `build.mjs` not importing the operator.

## Residual owner GOs (not this delivery)

1. **Production census** on AIR-817: operation-specific GO naming the pins `--status` prints on the deployed checkout, `--max-statements`, snapshot `observed`, `--catchup-expectation closed`.
2. **AIR-897 evidence**: copy the sanitized aggregate report onto AIR-897. Not a second census.
3. **EPG credits retirement**: a later, separate GO on AIR-817 after (2). An `observed` report is not automatically sufficient.

## Limits

- Nothing was read from production. The census numbers for production do not exist yet.
- This adapter is not a snapshot: equal cohort counts do not prove equal membership.
- An `observed` verdict is not `consistent` and is not retirement-ready.
- Page-consistency is two identical collects, not atomicity.
- The byte bound per statement is client-side on receipt; the database may already have read the rows.

Documentation impact: this page, the [evidence registry](../README.md), the [catalog-enrichment reference](../../reference/domain/catalog-enrichment.md), the [Film/Person reference](../../reference/domain/film-person.md), [film-person-lifecycle](../../architecture/film-person-lifecycle.md) (prose only), [epg-and-availability](../../architecture/epg-and-availability.md) (prose only) and the [census runbook](../../runbooks/catalog-credits-census.md). No ADR, schema, runtime or Mermaid change.
