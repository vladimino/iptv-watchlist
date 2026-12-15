# AIR-946 O3b: CAS footprint and schema probes

15 December 2026. Offline. No production read or write. The sampled Insights in the AIR-946 comment of 14 December 2026, 23:06 UTC, name the statements. This note says which path owns each one and what the code change does. It does not measure billed reads.

## Exact schema footprint

`scopeConditions` in `src/canonical-mutations.js` is the commit-time proof that every object of an opted-in scope still has its captured SQL. The only caller that passes `schemaScope` is `scripts/historical-inferred-runner.mjs`. `src/schema-scope.js` says it is operator tooling and is not imported by the Worker bundle. A Worker writer that passes no scope still asserts `schema_contract.version=?`.

The two `INSERT INTO film_person_cas` shapes with the footprint (36 executions / 3,262,968 reads and 20 / 1,135,480 in that window) are that operator path, twice per commit (reservation and domain write) over the closed object set. They are not the steady-state catalog read. The exact-object statements are unchanged. Nested `sqlite_master` scans stay inside that one-time proof.

## Steady-state probes

`catalogFilmIdentityProofs` and the other catalog reads opened with `readAuthority` and then called it again to compare state and generation. The second call walked `sqlite_master` and `schema_contract` although the fence uses neither. It now calls `readServedMarker`: one fresh read of the marker, fence and baseline rows. A missing table on the local stand-in repeats the opening classification. It is not `readWriterGate` and it does not return a version. The opening `readAuthority`, pins, reports and preflight are unchanged. Offline statement counts on the sqlite stand-in: a 50-id ratings label page 34 to 32, the events label page 36 to 32, one Started title read 30 to 26, and that read after one route admission 36 to 30. These are statement counts, not billed reads.

`readUniversal` (`CAPABILITY_SQL` in `src/catalog-enrichment-store.js`, the universal capability probe) keeps a positive object-set answer inside an existing `gateReuse`. The control row, including `universal_enabled`, is read on every call. Absent, partial and unreadable answers are not kept.

`keyedColumn` in `src/canonical-receipts.js` keeps a positive `operation_key` column answer the same way. `assertOperationKeyReady` already did this for `operationKeyStatus`. Absence is read every time.

No new cache, registry, flag or index.
