# Apply migration 0123 (Person source gender)

**Status: applied 30 December 2026** ([evidence](../evidence/catalog-enrichment/migration-0123-apply-2026-12-30.md)). The Product Owner assigned number 0123 on 30 December 2026. Number assignment, merge and deploy are not an apply: the apply needs its own operation approval. It follows the [global D1 schema delivery gate](../process/agent-workflow.md#global-d1-schema-delivery-from-migration-0068).

## Scope and pins

- Target: production D1 `iptv`. Predecessor: a complete, applied and accepted version 122 ([runbook](airing-rarity-schema-apply.md)).
- File [`migrations/0123_person_gender_source.sql`](../../migrations/0123_person_gender_source.sql): SHA-256 `b721413ee903678979a1c16401d61ea41aca184c0ebe6eea9070a8720ed45b56`, git blob `4015a9458897d8e2dc0b56669d190d73f6a11c13`.
- The guard, one `CREATE TABLE` and the version raise. Apply the whole file as one batch; the guard stops the other statements only inside the same batch.
- Risk class: **compatible additive**. The table is new and empty. No quiet window is needed.
- Compatibility: the delivered Worker works before and after. Before the apply, lookups commit without the gender and every page keeps «Актер». After it, Person enrichment writes a row when it looks a Person up; an already enriched Person gets it at its ordinary recheck. A positive table probe is cached for 10 minutes, so an applied table is seen at once.

## Precheck (read only)

```sql
SELECT id, version FROM schema_contract;
SELECT type, name FROM sqlite_master WHERE name = 'schema_contract_no_downgrade' OR lower(name) = 'person_gender_source' ORDER BY name;
```

Expected: one row, `id` 1 and `version` 122; exactly `trigger schema_contract_no_downgrade`. Stop on anything else. Check the SHA-256 of the file in the merged checkout and record the D1 Time Travel bookmark (`npx wrangler d1 time-travel info iptv`).

## Apply

```sh
npx wrangler d1 execute iptv --remote --file=migrations/0123_person_gender_source.sql
```

One attempt. A failed, lost or ambiguous answer stops the operation: run the precheck again and report before any retry. No restore and no downgrade.

## Readback (read only)

```sql
SELECT id, version, note FROM schema_contract;
SELECT type, name, sql FROM sqlite_master WHERE name = 'person_gender_source';
```

Expected: `version` 123 and the table with the SQL of the file. Record the bookmark, the reported rows read and written and the times, then update the [migration index](../../migrations/README.md), the [schema page](../reference/data/d1-schema.md#person-source-gender-migration-0123) and add dated evidence. Rows appear later with ordinary Person rechecks; `SELECT source, gender, COUNT(*) FROM person_gender_source GROUP BY source, gender` shows the fill.

## Recovery

A refused or failed batch leaves version 122 and no new object. After a successful apply nothing needs to be undone; a code rollback leaves the table inert.

Offline proof: `tests/migration-0123-person-gender.mjs` and `tests/person-gender.mjs`.
