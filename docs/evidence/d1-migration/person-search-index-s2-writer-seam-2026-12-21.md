# AIR-982 S2: Person search index writer seam and the composed batch bytes (21 Dec 2026)

**Scope.** [ADR 0270](../../adr/0270-canonical-person-search-detail-and-owner-editor-in-admin.md) decision 3, slice S2: every canonical Person writer that changes a searchable name fact, a name alias, merge or split membership or a retirement keeps the term unit of the Persons it touches exact **in its own fenced batch**. Offline only: the real numbered chain plus `migrations/staged/person-search-index.sql` on scratch sqlite3 through the D1 stand-in. No schema was applied anywhere, no flag or marker changed, no production read or write.

**What S2 delivers.** `src/person-search-index-writer.js` (the seam) and its wiring into `mutatePerson`, `mutateFilm` credits, `mergeFilms`, `recordPersonState`, `writeRecordEvidence`, `recordLocalizationSources` (Person), the Person Enrichment name effect, the dictionary demotion operator, `mergePersons` and `splitPerson`. While the staged tables are absent every writer is byte for byte what it was (the only addition is one bound `pragma_table_info` probe, the Film probe of AIR-903); with a partial schema every writer fails closed (`person_search_index_schema_inconsistent`). The `person_search_state` marker is **not** consulted by writers: it gates the reader (S4) and is opened by the reconciler (S3).

## Design

* **The unit is a pure function of the name inputs of the member records** (the localization dimension row, the automatic source rows and the `name` aliases of every record the Person holds), read through the current `person_record` membership exactly as the S7 reader does. A Person with no member record (a retired merge source) holds **no unit**; a Person with at least one member holds a unit (an unnamed Person has the `unnamed = 1` sort row). S3 parity must agree with this reading.
* **World plus input fence.** The seam reads the stored name image of the affected Persons, the writer applies its delta to an in-memory world with the very parameters it binds, and only the Persons whose image changed are rewritten. Each rewritten Person is preceded in the batch by an **input fence** (four `assertSql` statements: membership, localization rows, source rows, name aliases equal the modelled image) and followed by the unit replace. A model that disagrees with what the batch really writes fails the fence and rolls the **whole** batch back with the writer's own typed error, so a stale or wrong unit is never committed (`tests/person-search-index-writers.mjs`, section 6, and mutation checks below).
* **Credit paths fence every loaded Person.** `mutateFilm` credits and `mergeFilms` also fence the loaded Persons whose image did not change (four assertions each, riding outside the 60-statement project cap like the units), so a model miss fails the batch instead of leaving a stale unit; ordinary runtime does not rely on the S3 reconciler for freshness. This widens the conflict surface: a concurrent legitimate write to a credited-but-unchanged Person (a localization source, enrichment, a membership move) now rolls back the whole credit or merge batch with a typed, retryable error; the activation owner should know.
* **Merge and split** rewrite two or more units in one batch: the survivor (or the staying and the new Persons) are rewritten, a retired Person's rows are deleted.
* **Exempt writes** change no name input: the merge ledger, redirects, trusted-key rows (`rejectKeyRow`, `reverseKeyRow`), the identity dimension. They are listed with reasons in `tests/person-search-writer-inventory.mjs`.

## Tests (all offline)

| Test | What it proves |
| --- | --- |
| `tests/person-search-index-writers.mjs` | absent schema: no statement names the index; partial schema: refusal, nothing written; present schema: after each writer the stored units equal, row for row, the units rebuilt from the authority by `tests/support/person-search-parity.mjs` (record admission with aliases, a chain of merges, a split and a replayed split, state writes, held values, `mutatePerson`, credits with legacy aliases, `mergeFilms`, localization sources); the retired Person holds no unit; a wrong model rolls the batch back |
| `tests/person-search-index-enrichment.mjs`, `tests/person-search-index-demotion.mjs` | the Enrichment name effect and the demotion operator on their own fixtures |
| `tests/person-search-writer-inventory.mjs` | permanent: every write of a Person name or membership table under `src/` and `scripts/` is on a closed inventory (covered, producer, exempt); each covered file imports and calls the seam; each producer caller is listed and calls the seam; only the seam writes the derived tables; writers never read the marker |
| `tests/person-search-index-writer-bytes.mjs` | the composed-batch measurement below |

Mutation checks run once, by hand, on the final code: removing the alias mirror from `recordPersonState`, the membership move from `mergePersons`/`splitPerson`, the admission in the shadow, or the source delta of the Enrichment writer each makes `tests/person-search-index-writers.mjs` or `tests/person-search-index-enrichment.mjs` fail (a unit that differs from the authority, or a rolled-back batch). Renaming the planner call in a covered writer fails the inventory.

## The S1 byte-budget risk, measured on the composed batch

`node tests/person-search-index-writer-bytes.mjs` composes the real fence and the real unit for the largest Person the builder can unit (64 names of one 120-character word, 70 alias rows over 19 member records, 3- and 4-byte characters):

| Composed batch | Units | Statements | Encoded bytes | Max statement SQL | Max bound string |
| --- | --- | --- | --- | --- | --- |
| One Person, minted 32-character id, 3-byte | 1 | 391 | 690 036 | 615 | 28 465 |
| Same, 4-byte | 1 | 391 | 736 692 | 615 | 36 865 |
| One Person, legacy 116-character id, 3-byte | 1 | 391 | 1 328 638 | 615 | 28 797 |
| Same, 4-byte | 1 | 391 | 1 375 294 | 615 | 37 197 |
| Merge of 19 Persons, legacy ids (1 survivor unit, 18 removals) | 19 | 445 | 1 336 018 | 615 | 28 797 |
| Split into 7 Persons (staying plus `SPLIT_GROUP_CAP` 6), each a maximum unit, minted ids | 7 | 2 737 | 4 828 978 | 615 | 28 685 |
| Same, legacy ids | 7 | 2 737 | 9 310 812 | 615 | 30 677 |

The input fence of the largest image is 4 statements and 32 350 bytes.

* **Provider limits hold in every case:** at most 100 bound parameters per statement, at most 615 bytes of SQL per statement (limit 100 000), the largest bound string 37 197 bytes (limit 2 000 000), the largest row far below 2 000 000. A batch is one query.
* **The 1 000 000-byte and 950-statement figures are the repository's whole-set reference, not provider limits** (ADR 0243 precedent, `docs/reference/domain/film-search.md`). A single maximum unit with a minted id (32 characters) fits it **with** the fence and a 60-statement writer reserve (391 + 60 statements, 690 036 + 100 000 bytes). A legacy key-shaped id (116 characters, bound on every term row) exceeds the byte figure at the reachable maximum (1.33 MB), as S1 predicted; so does a merge or split whose rewritten units add up past it.
* **Decision taken in this slice (no ADR amendment, no owner gate):** as for Film, **no writer refuses an edit because of these numbers**; the activation owner measures the real provider path before the activation GO, which is a separate per-step GO in ADR 0270. The numbers above are the input to that measurement. Reaching the maximum needs 64 distinct names of one 120-character word each; ordinary Persons hold a handful of names and produce units of tens of rows.
* **Reachable maximum 7 681 rows.** The ADR keeps the contract bound 8 897 (a formula bound the builder cannot reach). The reachable figure 7 681 is recorded here and in the S1 evidence and `d1-schema.md`; the Accepted ADR text is not edited (documentation governance: an earlier decision is changed by a new ADR, and nothing here changes a decision).

## Risk to confirm before activation (not a blocker for S2)

A split into the staying Person plus six new Persons can only reach 2 737 statements if every resulting unit is at the reachable maximum, which needs the original Person to hold more than 64 distinct long names (the builder indexes the first 64 and flags `indexed_partial`; a split can surface names that were hidden). That batch exceeds the 950-statement project reference and has not been measured against the provider (a batch is one query, so the per-invocation query count is not the constraint; the unmeasured limits are batch duration and total size). It fails closed: the whole batch rolls back, nothing is half written, and the writer reports its storage error. The natural place for a deterministic bound is the **S6a/S6b owner command preview** (split and merge preview already compute the plan): it can refuse an oversized unit set before any write with a typed reason. The activation owner may also accept the risk because it needs an unusual Person. This is recorded for the S6a/S6b and activation decisions; S2 adds no new refusal.

## Limits and uncertainties

SQLite 3.45.1 stands in for D1; plans and statement limits were not re-read from the provider on this date. The stand-in refuses more than 100 bound parameters per statement but does not model the provider's per-invocation query allowance. The models are pinned by the parity oracle on the writers' real fixtures, not proven for every input: a Person the models miss is caught in the same batch by the input fence (the writer fails closed), and a Person whose unit is missing or stale for other reasons is repaired by the S3 reconciler.
