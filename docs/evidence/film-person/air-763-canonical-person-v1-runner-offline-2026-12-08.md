# AIR-763: offline preparation of the Canonical Person V1 live parity runner (8-9 Dec 2026)

Dated record of the offline delivery for card V1 ([AIR-763](https://trello.com/c/ETPLQq6T)) of [ADR 0236](../../adr/0236-canonical-person-lifecycle-and-person-enrichment.md) decision 11 step 5. **Offline only.** No production D1/R2 read or write, no snapshot, no census, no flag, Task, producer run, provider call or live harness run. The live V1 execution is a separate outcome that needs the owner-approved envelope in the [runbook](../../runbooks/canonical-person-reconciliation.md#the-v1-runner-air-763-preparation-dormant) and a GO naming the runner's exact bytes and git tree. Prerequisites (O2 [AIR-762](https://trello.com/c/86deliDI), S8 [AIR-759](https://trello.com/c/9KHB6NgO), S7 [AIR-758](https://trello.com/c/1eBLNbvZ)) were complete per the card.

The first version drove the S7 reader once per holder over production REST (about 1.4 million paced requests) and fenced on Person revisions only. The independent review of PR 1388 held both points; this revision replaces the design (bulk fenced capture, local replica replay of every holder, live grounding witnesses, Person + Film + marker fences).

## What was delivered

- `scripts/canonical-person-v1-parity.mjs`: `--status`, `--estimate`, `--verify` (design in the runbook).
- `src/domain/canonical-person-parity.js`: the harness collector and reader checks now use shared indexes (`filmographyIndex`, alias/former-id maps, a lazy owner-free projection) instead of per-holder scans, so a 56,000-holder replay is not quadratic. Behaviour is unchanged (`tests/canonical-person-parity.mjs` passes).
- `tests/canonical-person-v1-parity.mjs` (core suite).

## What the offline test proves

| Property | Outcome |
| --- | --- |
| Full replay | `passed` true on a world reconciled by the real O2 operator; every holder went through the real S7 on the replica; digests match; facts lossless vs the O2 baseline; witnesses grounded with zero mismatches; shapes the fixture lacks are reported as missing |
| Bounded production reads | A bulk capture, under 400 production statements on the fixture; every statement a `SELECT`/`WITH`; zero batches; the database dump and O2 `baseline.json`/`facts.json` bytes identical before and after; the replica is deleted at the end |
| Replica fidelity | A dropped live index stops the run (`schema_definition_mismatch`); a live-only change with no fence movement is a grounding mismatch and cannot pass |
| Fence | A Person revision, a Film-only `canonical_revision` row and an owner marker moving during the capture stop it; a Person moving during the grounding stops it; REAL writers (`splitPerson`, `mutateFilm`, `recordPersonState`) moving the data mid-capture are caught; a bump-less delete is caught by the per-table row counts; a revision row that appears or disappears is a movement (presence is compared exactly) |
| Real revisions | The replica holds the captured `canonical_revision` rows; `baseline.manifest.movedPersons` equals an independent computation from the live rows with both moved and unchanged holders (asserted on a prefilled world and on a sparse O2-style world) |
| Sparse contract | An O2-style world without any revision prefill passes the full parity; no zero row is created; a Person without a row is revision 0; a row that appears (first real writer, `recordPersonState`, during capture and during grounding) or disappears is a fence movement; baseline monotonicity (`baseline_revision_regressed` on a deleted or decreased positive revision; retired holders only counted); typed-legacy gap stops (`typed_legacy_gap_for_shadowed`) |
| Grounding completeness | Identical errors on both sides, an exhausted page cap and a stalled cursor are failures; attempted and observed calls are reported separately; a multi-page alias holder and a capped holder are replayed (alias continuation) and observed |
| Writer map | Every `src/` writer of a captured table is pinned with its guard (revision bump in the same batch, or the owner-review marker); a new writer breaks the test until traced |
| Estimate | The planning envelope includes capture, three fences and the grounding bound; a keyset scan over an exact multiple of the page size counts the extra terminal read |
| Pagination | A holder with 251 credits is replayed over several filmography pages, complete |
| Witness selection | Deterministic, per class, smallest multi-page shapes first, missing shapes listed |
| Other | no witnesses means no pass; loss/regression reported; one bounded overload retry on a live grounding read; pin/tree/dirty-tree/state refusals; new report file never overwritten; dormancy |

Measured offline (actual end-to-end, not a projection): the real reader replayed over ALL 56,000 holders of a synthetic seeded scratch replica took 431.8 s (7.7 ms and 27 statements per holder), while the full test suite ran concurrently on the same machine. The synthetic world has one record per Person and no large collections, so real data shapes may differ; the live run reports its own measured replay time.

## Not proven and open for the live run

- Live data shapes, the capture's paced wall time and whether production stays quiet for it: any covered revision movement stops the run by design.
- The strength of the replica depends on the schema comparison and the grounding witnesses; they are a bounded live observation, not a census.
- Local disclosure: the replica holds production rows in `--work-dir` until deleted; no raw data is committed.
- No V1 PASS and no O3 recheck is claimed.

## Documentation

Updated: the [reconciliation runbook](../../runbooks/canonical-person-reconciliation.md#the-v1-runner-air-763-preparation-dormant), the [Canonical Person reference](../../reference/domain/canonical-person.md), the [D1 schema contract](../../reference/data/d1-schema.md) (no schema change) and both evidence indexes. No Mermaid diagram, ADR or runtime topology changed.

## Correction of 9 Dec 2026 (sparse revision contract)

The live `--estimate` on the merged runner (Trello AIR-763, 9 Dec 2026) found 2,210 physical `canonical_revision` person rows for 56,239 holders. The runner delivered by PR 1388 stopped on any Person without a row (`revision_row_missing`), which contradicts the sparse contract every writer and reader uses (a missing row is revision 0). This was a defect of the delivered runner, not of production data. The narrow offline fix (this change) implements the sparse contract, adds the baseline monotonicity check, the explicit typed-legacy gap check and the logical/physical request accounting, and updates the runbook.

**Disclosure about the earlier delivery.** The test block that was meant to assert the manifest against an independent computation and the missing-row refusal was never inserted into `tests/canonical-person-v1-parity.mjs` in PR 1388 (the insertion anchor did not match and the replacement silently did nothing), although the PR text described those tests. The behaviour existed in the runner but was not asserted. This change adds those assertions (now for the sparse contract) so they run in the core suite.

## Correction of 9 Dec 2026 (Film-only fence movement)

The first live `--verify` (one invocation under the owner GO, 14:39:01-14:41:45 UTC, 407 read statements, no writes) stopped with `snapshot_moved_during_capture`: five Film revisions had moved, no Person revision, marker or table count. The cause of the stop is proven; which Film fields changed is not (the stop discards the capture before any comparison). The runner treated every Film revision movement as global, although V1 consumes only a narrow Film projection and Film writers run continuously.

Change (offline only, no production read or write): a fence that saw only Film revisions that appeared or increased rechecks the consumed projection of exactly the moved Films against the replica (`film` id/`canonical_identity`; `film_external_id` tmdb/tmdb_tv key, trust and conflict; `film_redirect` both columns; whole rows of both credit tables) and requires a second full fence equal to the judged one. Trace of the consumers: S7 `src/canonical-person-reader.js` reads `film_redirect` and the credit tables only; O2 `readSnapshot`/`verifiedFilms` reads `film.id`, `film.canonical_identity` and the tmdb/tmdb_tv `film_external_id` rows; the harness consumes only the resulting verified-films map. A test pins these sources to `FILM_PROJECTION`.

Regressions (real writers and synthetic effects mid-capture and mid-grounding): a metadata-only `mutateFilm` and an `updated_at` update pass with a recorded recheck; a changed `canonical_identity`, a same-count trust/conflict UPDATE, a redirect target change and same-count credit UPDATEs in both credit tables stop with `relevantProjectionChanged`; a Film admission stops on the row counts; a Person revision or a Film moving while the recheck reads stops as `snapshot_moved_during_film_recheck`; Film revisions that disappear or decrease stop. Person first-bump, merge/split, marker and count movement tests are unchanged.

Limits: bump-less in-place Film UPDATEs are still invisible (the documented residual); the projection equals the replica only at recheck time. Every stop now also returns and (with `--report-file`) saves a sanitized `stopEvidence` record (phase, intervals, fences, manifest, logical accounting, cleanup, O2 digests; no values), tested. The sanitized STOP evidence of the first invocation is on the Trello card; the runner has no V1 PASS and no O3 recheck is claimed. No new live run was made.

### Controller review of PR 1414 (9 Dec 2026): reusable proof and complete stop evidence

- A passing report now carries a private `filmProof` (terminal exact Film revisions, one projection digest per Film including redirects in both directions and both credit tables, terminal Person/marker/count fence summary), bound into `evidenceSha256` and to the projection contract hash, so a later O3 can adjudicate a Film movement without the deleted replica and without a full V1 (`adjudicateAgainstProof`, offline only; tested after replica deletion: metadata-only bump accepted; identity, trust/conflict, outgoing/incoming redirect and both credit-table changes, revision regression/disappearance, admission, Person and marker movement, a racing recheck, and a missing, tampered or contract-mismatched proof refused).
- A stop now keeps the fence that caused it (`observed*`), the confirming fence read after a recheck (`confirming*`), the recheck record (intervals, per-table comparison summary, outcome) and the correct phase; an accepted fence appears only after the judgement succeeded. A report-file write failure is disclosed beside the original stop and never overwrites.
- The proof claim is stated as equality at a boundary after the projection reads and before the confirming scan, not immobility through the scan; the consumer pin is documented as covering table names, the O2 column lists and the reader's `film_redirect` columns.

### Controller delta review of PR 1414 (P1.1a): the proof is eligible only from a passing V1

The final V1 eligibility is now computed before the evidence is built and is part of the hashed evidence (`evidence.eligibility`); a nonpassing run carries no `filmProof` and `evidence.filmProof` is null. `adjudicateAgainstProof` refuses a missing, false or inconsistent verdict (including a flipped outer `passed` with unchanged evidence) as `film_proof_ineligible` before any read, asserted with a read counter, using a genuine `passed:false` run (zero witnesses). A freshness result is not V1 acceptance, Controller/owner acceptance or an O3 GO.
